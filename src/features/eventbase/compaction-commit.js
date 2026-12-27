/**
 * ============================================================================
 * COMMITTING A PASS (plans/compaction.md, section 4)
 * ============================================================================
 * When a pass's reading ends and was not stopped, the pass moves the boundary to the newest message every story message up
 * to which the collection in use has read, updates the rolling summary, builds the recap, and writes the pass record on the
 * boundary message and saves the chat. All or nothing: nothing a reply reads (the boundary, the summary, the recap) changes
 * until that save, and a stopped or cancelled pass writes no record. The windows it read stay read, and the next pass
 * commits them.
 * ============================================================================
 */
import { log } from '../../sillytavern/log.js';
import { chatMessages, openChatStoryOrder } from '../../shared/chat-messages.js';
import { PASS_RECORD_VERSION } from './compaction-core.js';
import { findPassRecord, forgetMeasurement, writePassRecord } from './compaction.js';
import { collectionInUse } from './eventbase-chat-collections.js';
import { isMessageKnown, sourceMessageHashes } from './eventbase-message-hash.js';
import { messageReadCheckOf } from './eventbase-store.js';
import { SETTLE_LAG_MESSAGE_COUNT } from './eventbase-workflow.js';
import { messagesAfterSummary } from './rolling-summary-core.js';
import { summaryHashOf, updateRollingSummary } from './rolling-summary.js';
import { buildSummarizerInjection } from './summarizer-injection.js';

/**
 * The chat message a pass would put its record on: the newest one after the old boundary such that every story message up
 * to and including it is read in the collection in use. A message with no text takes no place and never ends the
 * boundary, and a summary a message source answers for ends it only when every message it stands for is read. The latest
 * exchange never holds it, as a swipe or a regeneration could change it.
 *
 * @param {ReturnType<typeof openChatStoryOrder>} storyOrder
 * @param {string} registryKey - The collection in use
 * @param {{chatIndex: number}|null} previous - The record the chat has now (findPassRecord)
 * @returns {{chatIndex: number, storyEnd: number, startStory: number}|null} storyEnd: the story messages before it, counted from 0, are
 *   committed; startStory: where the pass's messages start; null when the boundary has not moved
 */
export function nextBoundaryOf(storyOrder, registryKey, previous) {
    const { messages, places } = storyOrder;
    const startStory = previous ? places[previous.chatIndex].end : 0;
    const limit = Math.max(0, messages.length - SETTLE_LAG_MESSAGE_COUNT);
    const isRead = messageReadCheckOf(registryKey);
    let readUpTo = startStory;
    while (readUpTo < limit && isMessageKnown(sourceMessageHashes(messages[readUpTo]), isRead)) readUpTo++;
    let boundary = null;
    for (let chatIndex = (previous?.chatIndex ?? -1) + 1; chatIndex < places.length; chatIndex++) {
        const { start, end } = places[chatIndex];
        if (end === start) continue;
        if (end > readUpTo) break;
        boundary = { chatIndex, storyEnd: end, startStory };
    }
    return boundary;
}

/**
 * Where the message a summary now covers through stands in story order, counted from 0, so the next pass finds it there
 * rather than by its hash alone (messagesAfterSummary): two identical messages hash the same. The previous record's
 * position when no summary call of this update worked, as the summary then covers what it did.
 *
 * @param {{messages: object[]}} storyOrder - The open chat in story order, as the summary read it
 * @param {{throughMessage: object|null}} summary - updateRollingSummary's result
 * @param {{record: {summaryThroughIndex?: number|null}}|null} previous - The record the chat had
 * @returns {number|null}
 */
function throughIndexOf(storyOrder, summary, previous) {
    if (!summary.throughMessage) return previous?.record.summaryThroughIndex ?? null;
    const index = storyOrder.messages.indexOf(summary.throughMessage);
    return index >= 0 ? index : null;
}

/** The recap a commit stores: the newest events with message-number labels (buildSummarizerInjection), '' with none. */
async function buildRecap(settings) {
    const { text } = await buildSummarizerInjection(settings, collectionInUse(settings), null);
    return text;
}

/**
 * Commit a pass: move the boundary, update the rolling summary, build the recap and write the record.
 *
 * @param {object} commit
 * @param {object} commit.settings - VectFox settings
 * @param {object} commit.collection - The collection in use (collectionInUse's `collection`)
 * @param {AbortSignal|null} [commit.signal] - A stopped or cancelled pass commits nothing
 * @param {boolean} [commit.isProgressShown] - Show the summary calls on the progress panel
 * @returns {Promise<{isCommitted: boolean, reason: 'committed'|'not-moved'|'stopped'|'message-left', messagesCommitted: number, isSummaryFailed: boolean}>}
 */
export async function commitPass({ settings, collection, signal = null, isProgressShown = false }) {
    const none = reason => ({ isCommitted: false, reason, messagesCommitted: 0, isSummaryFailed: false });
    if (signal?.aborted) return none('stopped');
    const storyOrder = openChatStoryOrder();
    const previous = findPassRecord(collection.registryKey);
    const boundary = nextBoundaryOf(storyOrder, collection.registryKey, previous);
    if (!boundary) return none('not-moved');
    const message = chatMessages()[boundary.chatIndex];

    // The summary, from the previous one and the messages after what it covers, up to the new boundary. A failure keeps
    // the previous summary and what it covers; so does a pass with no summary yet, which reads from the chat's start.
    const previousSummary = previous?.record.summary ?? '';
    const previousThrough = previous?.record.summaryThrough ?? null;
    const summaryMessages = messagesAfterSummary(
        storyOrder.messages.slice(0, boundary.storyEnd), previousThrough, summaryHashOf, previousThrough == null ? 0 : boundary.startStory,
        previous?.record.summaryThroughIndex ?? null,
    );
    const summary = await updateRollingSummary({ settings, summary: previousSummary, summaryThrough: previousThrough, messages: summaryMessages, signal, isProgressShown });
    if (signal?.aborted) return none('stopped');

    // The recap, built once, its lines labelled with message numbers.
    const recap = await buildRecap(settings);
    if (signal?.aborted) return none('stopped');

    const messagesCommitted = boundary.storyEnd - boundary.startStory;
    const record = {
        version: PASS_RECORD_VERSION,
        registryKey: collection.registryKey,
        summary: summary.summary,
        summaryThrough: summary.summaryThrough,
        summaryThroughIndex: throughIndexOf(storyOrder, summary, previous),
        recap,
        committedAt: new Date().toISOString(),
        messagesCommitted,
    };
    if (!await writePassRecord(message, record)) return none('message-left');

    forgetMeasurement();
    globalThis.document?.dispatchEvent(new CustomEvent('vectfox:collections-updated'));
    log.lifecycle(`[Compaction] Committed ${messagesCommitted} message(s) up to chat message ${boundary.chatIndex}${summary.isFailed ? ' (the summary failed, so the previous one stays)' : ''}`);
    return { isCommitted: true, reason: 'committed', messagesCommitted, isSummaryFailed: summary.isFailed };
}

/**
 * Rebuild only the recap in the newest record, as after a stretch was read again: its events changed, so the lines the
 * recap shows did. The summary stays.
 *
 * @param {object} settings - VectFox settings
 * @param {object} collection - The collection in use
 * @returns {Promise<boolean>} Whether a record was changed
 */
export async function rebuildRecap(settings, collection) {
    const previous = findPassRecord(collection.registryKey);
    if (!previous) return false;
    const recap = await buildRecap(settings);
    if (recap === previous.record.recap) return false;
    return writePassRecord(previous.message, { ...previous.record, recap });
}

/**
 * Rebuild the rolling summary from the chat's first message up to the boundary, in chunks, and write it into the newest
 * record (the ChatHistory page's Rebuild summary).
 *
 * @param {object} settings - VectFox settings
 * @param {object} collection - The collection in use
 * @param {AbortSignal|null} [signal]
 * @returns {Promise<{isRebuilt: boolean, reason: 'rebuilt'|'no-record'|'failed'}>} A failed rebuild changes nothing
 */
export async function rebuildSummary(settings, collection, signal = null) {
    const previous = findPassRecord(collection.registryKey);
    if (!previous) return { isRebuilt: false, reason: 'no-record' };
    const storyOrder = openChatStoryOrder();
    const messages = storyOrder.messages.slice(0, storyOrder.places[previous.chatIndex].end);
    const result = await updateRollingSummary({ settings, summary: '', summaryThrough: null, messages, signal, isProgressShown: true });
    if (result.isFailed) return { isRebuilt: false, reason: 'failed' };
    const isWritten = await writePassRecord(previous.message, {
        ...previous.record, summary: result.summary, summaryThrough: result.summaryThrough, summaryThroughIndex: throughIndexOf(storyOrder, result, null),
    });
    return { isRebuilt: isWritten, reason: isWritten ? 'rebuilt' : 'no-record' };
}
