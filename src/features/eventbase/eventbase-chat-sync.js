/**
 * Running EventBase over the open chat: the memory pass, one run at a time (runAutoSync), which src/index.js runs after chat
 * events, and the Vectorize Content dialog's runs (runEventBaseOnOpenChat).
 *
 * A pass reads the chat only when the last reply's prompt reached the threshold (compaction-core.js), reads the oldest
 * unread messages until the unread ones left fit in the watermark, and commits (compaction-commit.js): the boundary moves,
 * the rolling summary updates, the recap is built and the pass record is saved. It runs in the background after the reply
 * that crossed the threshold; a reply sent meanwhile waits for it (compaction.js, waitForRunningPass).
 */
import { getCurrentChatId } from '../../sillytavern/chat.js';
import { is_send_press } from '../../sillytavern/generation.js';
import { log } from '../../sillytavern/log.js';
import { openChatStoryOrder, storyMessages } from '../../shared/chat-messages.js';
import { getChatUUID } from '../../shared/collection-ids.js';
import { isVectFoxEnabled } from '../../shared/feature-gate.js';
import { isInvalidModelConfigError, notifyInvalidModel } from '../../shared/model-config-notifier.js';
import { progressTracker } from '../../shared/progress-tracker.js';
import { isBackendAvailable } from '../vector-backend/index.js';
import { commitPass, rebuildRecap } from './compaction-commit.js';
import { compactionPercentsOf, decidePass, describeTooBig, unreadStretchOf, watermarkRange } from './compaction-core.js';
import { findPassRecord, measurementOf, runTrackedPass } from './compaction.js';
import { collectionInUse, showNoCollectionInUse } from './eventbase-chat-collections.js';
import { isMessageKnown, sourceMessageHashes } from './eventbase-message-hash.js';
import { prepareChatForPass } from './eventbase-pass-setup.js';
import { getAutoSyncMarker, messageReadCheckAsItStands, pauseCollectionAutoSync } from './eventbase-store.js';
import {
    EVENT_WINDOWS_UNREAD, countUnfinishedWindows, getAutoSyncWindowSize, getChatAutoSyncStatus, notifyUnfinishedWindows, runEventBaseIngestion,
} from './eventbase-workflow.js';
import { tokenCounterOf } from './prompt-counts.js';

/** Chats already told that a pass left windows undone, so a failing provider does not toast on every pass. */
const chatsWarnedOfUnfinishedWindows = new Set();

/** Chats already told that what VectFox does not manage fills the prompt by itself (describeTooBig). */
const chatsToldOfTooBigPrompt = new Set();

/** Chats already told that the rolling summary failed, until a summary succeeds. */
const chatsToldOfSummaryFailure = new Set();

/** Chats already told that a pass could not move the boundary past an unread message, until a pass commits. */
const chatsToldOfStuckBoundary = new Set();

/** The pass going on, which any pass asked for meanwhile joins, so two runs never read the chat at once. */
let autoSyncRunGoingOn = null;

/** The messages a count of tokens is taken of at a time, so a long chat does not start a thousand counts at once. */
const TOKEN_COUNT_BATCH = 50;

/** Each message's tokens, by the tokenizer the last reply was measured with. */
async function tokensOfMessages(messages, isChatCompletion) {
    const count = tokenCounterOf(isChatCompletion);
    const tokens = [];
    for (let start = 0; start < messages.length; start += TOKEN_COUNT_BATCH) {
        const batch = messages.slice(start, start + TOKEN_COUNT_BATCH);
        tokens.push(...await Promise.all(batch.map(message => count(String(message?.mes ?? '')))));
    }
    return tokens;
}

/**
 * The messages the next pass would read: the unread messages after the boundary, less the tail that fits in the watermark.
 *
 * @param {object} settings - VectFox settings
 * @param {{isChatCompletion: boolean, room: number}} measurement
 * @param {number} startIndex - The first unread story message, counted from 0: where the boundary's message ends
 * @returns {Promise<number>} How many messages from startIndex the pass reads
 */
async function readCountOf(settings, measurement, startIndex) {
    const { watermarkPercent } = compactionPercentsOf(settings);
    const messageTokens = await tokensOfMessages(storyMessages().slice(startIndex), measurement.isChatCompletion);
    return watermarkRange({ messageTokens, watermarkTokens: measurement.room * watermarkPercent / 100 }).readCount;
}

/** Say once a chat that the rolling summary failed, until a summary succeeds; and forget it once one does. */
function noticeSummaryOutcome(uuid, isSummaryFailed) {
    if (!isSummaryFailed) {
        chatsToldOfSummaryFailure.delete(uuid);
        return;
    }
    if (chatsToldOfSummaryFailure.has(uuid)) return;
    chatsToldOfSummaryFailure.add(uuid);
    globalThis.toastr?.warning(
        'The pass committed its messages, but the rolling summary failed, so the previous summary stays and the next pass summarizes from there. Check the EventBase model on the Core page.',
        'VectFox: rolling summary',
        { timeOut: 15000, extendedTimeOut: 5000 },
    );
}

/** Pause the collection in use, when a model the provider no longer knows ended a run, with the one notice. */
function pauseForInvalidModel(error, settings, uuid) {
    notifyInvalidModel(error.message);
    const collection = collectionInUse(settings, { chatUUID: uuid }).collection;
    if (collection) pauseCollectionAutoSync(collection.registryKey);
}

/**
 * Whether the collection has read each of a list of story messages, by its index in the list, as it stands now.
 *
 * @param {string} registryKey - The collection's registry key ("backend:id")
 * @param {object[]} messages - The chat's story messages (storyMessages)
 * @returns {(index: number) => boolean}
 */
function storyReadCheckOf(registryKey, messages) {
    const isRead = messageReadCheckAsItStands(registryKey);
    return index => isMessageKnown(sourceMessageHashes(messages[index]), isRead);
}

/**
 * The unread messages a pass reads before its own windows: those between the boundary and the collection's auto-sync
 * start marker, up to where the pass ends (unreadStretchOf). None for a chat with no collection yet, whose first pass
 * starts its marker at the first message.
 *
 * @param {object|null} collection - The collection in use
 * @param {number} startIndex - The first story message after the boundary, counted from 0
 * @param {number} endAtMessage - The message the pass ends at, from 1
 * @returns {{startFromMessage: number, endAtMessage: number}|null}
 */
function stretchBeforeMarkerOf(collection, startIndex, endAtMessage) {
    const marker = collection ? getAutoSyncMarker(collection.registryKey) : undefined;
    if (typeof marker !== 'number' || marker <= startIndex) return null;
    return unreadStretchOf({
        startIndex,
        endIndex: Math.min(marker, endAtMessage),
        isStoryMessageRead: storyReadCheckOf(collection.registryKey, storyMessages()),
    });
}

/**
 * Run EventBase over the chat for a pass, with the errors a pass answers itself.
 *
 * @param {object} options - runEventBaseIngestion's
 * @param {object} settings - VectFox settings
 * @param {string} uuid - The chat's UUID
 * @returns {Promise<object|null>} The run's result; null when the pass ends here
 */
async function ingestForPass(options, settings, uuid) {
    try {
        const result = await runEventBaseIngestion(options);
        log.lifecycle(`[AutoSync] runEventBaseIngestion result: ${result.eventsExtracted} events from ${result.windowsProcessed} windows, ${result.windowsSkipped ?? 0} skipped`);
        log.trace('[AutoSync] runEventBaseIngestion result:', result);
        return result;
    } catch (error) {
        // The collection's events, which its record left windows to, could not be read: the next pass tries again.
        if (error?.code === EVENT_WINDOWS_UNREAD) {
            log.warn(`[AutoSync] ${error.message} The listing met: ${error.problem}`);
            return null;
        }
        // Thrown on, the error would reach no one who can act, and every pass would fail again.
        if (isInvalidModelConfigError(error)) {
            pauseForInvalidModel(error, settings, uuid);
            return null;
        }
        throw error;
    }
}

/**
 * Say once a chat that a pass read but could not move the boundary, naming the first unread message, as a commit that
 * did not move is otherwise silent and the prompt would never shrink; forget it once a pass commits. Not when the
 * pass's own run already said which windows it left undone, which is why.
 *
 * @param {string} uuid - The chat's UUID
 * @param {object} commit - commitPass's result
 * @param {{collection: object, startIndex: number, endAtMessage: number, hasToldOfUnfinished: boolean}} pass
 */
function noticeStuckBoundary(uuid, commit, { collection, startIndex, endAtMessage, hasToldOfUnfinished }) {
    if (commit.isCommitted) {
        chatsToldOfStuckBoundary.delete(uuid);
        return;
    }
    if (commit.reason !== 'not-moved' || hasToldOfUnfinished || chatsToldOfStuckBoundary.has(uuid)) return;
    const unread = unreadStretchOf({ startIndex, endIndex: endAtMessage, isStoryMessageRead: storyReadCheckOf(collection.registryKey, storyMessages()) });
    if (!unread) return;
    chatsToldOfStuckBoundary.add(uuid);
    const text = `Message ${unread.startFromMessage} is not read yet, so VectFox cannot take it or the messages after it out of the prompt. `
        + 'Run Vectorize Content for this chat to read it, or check the console log for why it was not read.';
    log.warn(`[AutoSync] ${text}`);
    globalThis.toastr?.warning(text, 'VectFox: memory pass', { timeOut: 20000, extendedTimeOut: 10000 });
}

/**
 * Read a pass's messages and commit it. Unread messages before the collection's auto-sync start marker, which the pass's
 * own windows never reach, are read first, as a manual run reads them: the boundary cannot move past an unread message.
 *
 * @param {object} pass
 * @param {object} pass.settings - VectFox settings
 * @param {string} pass.uuid - The chat's UUID
 * @param {object|null} pass.collection - The collection in use; none before the chat's first pass, which makes it
 * @param {number} pass.startIndex - The first story message after the boundary, counted from 0
 * @param {{startFromMessage: number, endAtMessage: number}|null} pass.stretchBeforeMarker - stretchBeforeMarkerOf's
 * @param {number} pass.endAtMessage - The message the pass ends at, from 1, in the window that holds it
 * @param {number} pass.windowSize
 * @param {AbortSignal} pass.signal - Stops the pass: its Cancel button, or the chat changing
 */
async function readAndCommit({ settings, uuid, collection, startIndex, stretchBeforeMarker, endAtMessage, windowSize, signal }) {
    const runOptions = {
        messages: storyMessages(),
        chatUUID: uuid,
        settings,
        // The collection in use, resolved above. Left to itself, ingestion builds the ID from the live character
        // name, which in a group chat is whoever speaks this turn, so each speaker would get a collection of their
        // own that nothing reading the collection in use ever sees (Doc/technical/collection_helper.md, collectionInUse).
        collectionIdOverride: collection?.collectionId ?? null,
        // A pass reads in Vectorize Content's window size, with no overlap.
        windowSizeOverride: windowSize,
        windowOverlapOverride: 0,
        abortSignal: signal,
    };
    const results = [];
    if (stretchBeforeMarker) {
        log.lifecycle(`[AutoSync] Reading messages ${stretchBeforeMarker.startFromMessage}–${stretchBeforeMarker.endAtMessage} first: unread, and before the auto-sync start marker`);
        const caughtUp = await ingestForPass({ ...runOptions, ...stretchBeforeMarker, progressTitle: 'Reading older unread messages' }, settings, uuid);
        if (!caughtUp || signal.aborted) return;
        results.push(caughtUp);
    }
    const result = await ingestForPass({ ...runOptions, isAutoSync: true, endAtMessage }, settings, uuid);
    if (!result || signal.aborted) return;
    results.push(result);

    const unfinished = results.find(run => countUnfinishedWindows(run) > 0);
    if (!unfinished) {
        chatsWarnedOfUnfinishedWindows.delete(uuid);
    } else if (!chatsWarnedOfUnfinishedWindows.has(uuid)) {
        chatsWarnedOfUnfinishedWindows.add(uuid);
        notifyUnfinishedWindows(unfinished, 'The next pass sends them again.', { timeOut: 15000 });
    }

    const committing = collectionInUse(settings, { chatUUID: uuid }).collection;
    if (!committing) return;
    try {
        const commit = await commitPass({ settings, collection: committing, signal, isProgressShown: settings.autosync_show_progress_modal === true });
        if (commit.isCommitted) noticeSummaryOutcome(uuid, commit.isSummaryFailed);
        noticeStuckBoundary(uuid, commit, { collection: committing, startIndex, endAtMessage, hasToldOfUnfinished: Boolean(unfinished) });
    } catch (error) {
        if (isInvalidModelConfigError(error)) pauseForInvalidModel(error, settings, uuid);
        else log.error('[AutoSync] Committing the pass failed, so nothing it read is taken out of the prompt:', error);
    }
}

/**
 * The pass: when the last reply's prompt reached the threshold and the reply that crossed it has arrived, read the oldest
 * unread messages and commit. With none in use it writes nothing, and says so in red for each pass due. A model the
 * provider no longer knows pauses the collection in use, with one notice, so it stops failing on every message.
 *
 * @param {object} settings - VectFox settings
 * @param {string|null} [triggerEvent] - The SillyTavern event that scheduled this sync
 * @returns {Promise<void>}
 */
async function synchronizeChat(settings, triggerEvent = null) {
    log.lifecycle(`[AutoSync] synchronizeChat: invoked (trigger=${triggerEvent || 'unknown'})`);

    if (!isVectFoxEnabled(settings)) {
        log.verbose('[AutoSync] BAIL: VectFox master switch OFF');
        return;
    }

    const chatId = getCurrentChatId();
    if (!chatId) {
        log.verbose('[AutoSync] BAIL: no chatId');
        return;
    }

    const uuid = getChatUUID();
    if (!uuid) {
        log.verbose('[AutoSync] BAIL: no chatUUID');
        return;
    }

    // Is a pass due: the last reply's prompt at the threshold, and that reply in. Checked before the chat gets a collection,
    // so a short chat never does. The range is not known yet, so it is asked for as a whole window.
    const percents = compactionPercentsOf(settings);
    const windowSize = getAutoSyncWindowSize(settings);
    const measurement = await measurementOf(chatId);
    const decide = (readCount, hasRecord) => decidePass({
        measurement, chatId, thresholdPercent: percents.thresholdPercent, trigger: triggerEvent, hasRecord, readCount, windowSize,
    });
    const due = decide(windowSize, false);
    if (!due.isStarting) {
        log.verbose(`[AutoSync] No pass: ${due.reason}`);
        return;
    }

    if (!(await prepareChatForPass(settings)).isReady) return;
    const inUse = collectionInUse(settings, { chatUUID: uuid, chatId });
    const collection = inUse.collection;
    if (!collection && (inUse.collections.length || inUse.lockedElsewhere.length)) {
        showNoCollectionInUse(inUse, 'the memory pass wrote nothing');
        return;
    }
    if (collection?.isAutoSyncPaused) {
        log.verbose(`[AutoSync] BAIL: the passes of ${collection.registryKey} are paused`);
        return;
    }

    // What the pass reads: from the boundary up to the tail that fits in the watermark.
    const previousRecord = collection ? findPassRecord(collection.registryKey) : null;
    const startIndex = previousRecord ? openChatStoryOrder().places[previousRecord.chatIndex].end : 0;
    const readCount = await readCountOf(settings, measurement, startIndex);
    const decision = decide(readCount, Boolean(previousRecord));
    if (decision.reason === 'too-big') {
        if (!chatsToldOfTooBigPrompt.has(uuid)) {
            chatsToldOfTooBigPrompt.add(uuid);
            const text = describeTooBig(measurement, percents);
            log.warn(`[AutoSync] ${text}`);
            globalThis.toastr?.warning(text, 'VectFox', { timeOut: 20000, extendedTimeOut: 10000 });
        }
        return;
    }
    if (!decision.isStarting) {
        log.verbose(`[AutoSync] No pass: ${decision.reason}`);
        return;
    }
    chatsToldOfTooBigPrompt.delete(uuid);

    // The pass ends at the message just before the tail; its windows end at the one that holds it.
    const endAtMessage = startIndex + readCount;
    // Unread messages before the auto-sync start marker are read first, as the pass's own windows never reach them.
    const stretchBeforeMarker = stretchBeforeMarkerOf(collection, startIndex, endAtMessage);
    const firstMessage = stretchBeforeMarker?.startFromMessage ?? startIndex + 1;
    await runTrackedPass({ chatId, firstMessage, lastMessage: endAtMessage }, signal =>
        readAndCommit({ settings, uuid, collection, startIndex, stretchBeforeMarker, endAtMessage, windowSize, signal }));
}

/**
 * The memory pass, one run at a time: the run going on, or else a new one. src/index.js runs it after chat events.
 *
 * @param {object} settings - VectFox settings
 * @param {string|null} [triggerEvent] - The SillyTavern event that scheduled this sync
 * @returns {Promise<void>}
 */
export function runAutoSync(settings, triggerEvent = null) {
    if (autoSyncRunGoingOn) return autoSyncRunGoingOn;
    const ending = synchronizeChat(settings, triggerEvent).finally(() => {
        if (autoSyncRunGoingOn === ending) autoSyncRunGoingOn = null;
    });
    autoSyncRunGoingOn = ending;
    return ending;
}

/**
 * The open chat's status (getChatAutoSyncStatus) with where the cycle of memory passes stands: how full the last reply's
 * prompt was, as a share of 1 (lastFullness), and how many messages the last pass committed (lastPassMessageCount),
 * each null before there is one. The AutoSync page and /vf-status read it.
 *
 * @param {object} settings - VectFox settings
 * @param {{shouldProbeBackend?: boolean}} [options] - getChatAutoSyncStatus's
 * @returns {Promise<object>}
 */
export async function getChatPassStatus(settings, options) {
    const status = await getChatAutoSyncStatus(settings, options);
    if (!status.registryKey) return status;
    return {
        ...status,
        lastFullness: (await measurementOf(getCurrentChatId()))?.fullness ?? null,
        lastPassMessageCount: findPassRecord(status.registryKey)?.record.messagesCommitted ?? null,
    };
}

/**
 * Run EventBase over the open chat from startFromMessage to endAtMessage. The workflow puts its verdict on the progress
 * panel, unless the caller has a next step (shouldCompleteProgress); the caller says the rest, as a failure throws to it.
 *
 * @param {object} settings - VectFox settings
 * @param {AbortSignal|null} abortSignal - Stops the run
 * @param {{startFromMessage?: number, endAtMessage?: number|null, isReadingAgain?: boolean,
 *   shouldCompleteProgress?: boolean, progressTitle?: string, parallelWindows?: number, progressPlan?: object|null,
 *   skipTipFallback?: boolean, collectionIdOverride?: string|null, windowSizeOverride?: number}} [run] -
 *   collectionIdOverride: New collection's collection, else the chat's run target; windowSizeOverride: the collection's
 *   window size; the rest as runEventBaseIngestion takes them
 * @returns {Promise<object|null>} runEventBaseIngestion's result, or null when the run could not start, having said why
 * @throws When the run fails, or the chat changes while it runs
 */
export async function runEventBaseOnOpenChat(settings, abortSignal = null, {
    startFromMessage = 1,
    endAtMessage = null,
    isReadingAgain = false,
    shouldCompleteProgress = true,
    progressTitle = undefined,
    parallelWindows = 1,
    progressPlan = null,
    skipTipFallback = false,
    collectionIdOverride = null,
    windowSizeOverride = undefined,
} = {}) {
    const chatId = getCurrentChatId();
    if (!chatId) {
        toastr.info('No chat selected', 'Vectorization aborted');
        return null;
    }

    const backendName = settings.vector_backend || 'standard';
    if (!(await isBackendAvailable(backendName, settings))) {
        toastr.error(
            `Backend "${backendName}" is not available. Check your settings or start the backend service.`,
            'Vectorization aborted',
        );
        log.error(`VectFox: Backend ${backendName} failed health check before vectorization`);
        return null;
    }

    if (abortSignal?.aborted) return null;
    if (is_send_press) {
        toastr.info('Message generation is in progress.', 'Vectorization aborted');
        return null;
    }

    const result = await runEventBaseIngestion({
        messages: storyMessages(),
        startFromMessage,
        endAtMessage,
        isReadingAgain,
        shouldCompleteProgress,
        progressTitle,
        chatUUID: getChatUUID(),
        settings,
        abortSignal,
        isAutoSync: false,
        parallelWindows,
        progressPlan,
        skipTipFallback,
        collectionIdOverride,
        windowSizeOverride,
    });

    if (chatId !== getCurrentChatId()) {
        progressTracker.complete(false, 'Chat changed during vectorization');
        throw new Error('Chat changed during vectorization');
    }
    await commitAfterManualRun(settings, { isReadingAgain, abortSignal });
    return result;
}

/**
 * What a manual run leaves for the memory pass's state. A run that reached past the boundary commits as a pass does, so
 * what it read leaves the prompt; a run that read a stretch again rebuilds only the recap in the newest record, as its
 * events changed, and leaves the summary alone. A stopped run commits nothing. Never fails the run.
 */
async function commitAfterManualRun(settings, { isReadingAgain, abortSignal }) {
    if (abortSignal?.aborted || !isVectFoxEnabled(settings)) return;
    const collection = collectionInUse(settings).collection;
    if (!collection) return;
    try {
        if (isReadingAgain) await rebuildRecap(settings, collection);
        else await commitPass({ settings, collection, signal: abortSignal, isProgressShown: true });
    } catch (error) {
        log.warn('[AutoSync] Committing what the run read failed, so it stays in the prompt until the next pass:', error);
    }
}
