/**
 * ============================================================================
 * COMPACTION — the state a memory pass runs on (plans/compaction.md)
 * ============================================================================
 * Three things live here, each a small piece of module state SillyTavern's events and the reply step share:
 *   - the fullness of the last reply's prompt, measured as the reply goes out (setCompactionMeter);
 *   - the pass going on in the open chat, which a reply sent meanwhile waits for (runTrackedPass, waitForRunningPass);
 *   - the pass record on a chat message, which says how far the chat was read and holds the summary and recap the top of
 *     the prompt shows (findPassRecord, writePassRecord).
 * The decisions themselves are in compaction-core.js; the pass is run by eventbase-chat-sync.js and committed by
 * compaction-commit.js.
 * ============================================================================
 */
import { getContext, getCurrentChatId } from '../../sillytavern/chat.js';
import { eventSource, event_types } from '../../sillytavern/events.js';
import { log } from '../../sillytavern/log.js';
import { chatMessages } from '../../shared/chat-messages.js';
import { button } from '../../shared/gui-dna/gui-dna-core.js';
import { PASS_RECORD_KEY, fullnessOf, isPassRecordValid, roomOf } from './compaction-core.js';
import { sourceMessageHashes } from './eventbase-message-hash.js';
import { messageReadCheckAsItStands } from './eventbase-store.js';
import { promptCountsOf } from './prompt-counts.js';

/** How long a generation stays marked as a reply (markReplyGeneration), in ms: its data follows the reply step at once. */
const REPLY_MARK_LIFETIME_MS = 60000;

// ---------------------------------------------------------------------------
// Fullness
// ---------------------------------------------------------------------------

/** @type {{chatId: string, at: number}|null} The reply the reply step handed over, for the next generation's data. */
let replyMark = null;

/**
 * @typedef {object} Measurement
 * @property {string} chatId - The chat the reply was in
 * @property {number} promptTokens - The reply prompt's tokens
 * @property {number} room - SillyTavern's room for the prompt, in tokens
 * @property {number} fullness - promptTokens over room
 * @property {boolean} isChatCompletion - Which tokenizer counted it
 */

/** @type {Measurement|null} The last reply's, for the open chat. It needs no saving: the next reply measures again. */
let lastMeasurement = null;

/** The measurement under way, so a pass that starts as the reply arrives waits for it. */
let measuringNow = Promise.resolve();

/**
 * Mark the generation about to send its data as a reply in a chat: the reply step handled it as one, meaning not a quiet
 * prompt, VectFox on and a chat open. SillyTavern's data event does not say what kind of generation sent it, so only a
 * marked one is measured, and another extension's own generation never counts. Short-lived, and taken by one event.
 * @param {string} chatId
 */
export function markReplyGeneration(chatId) {
    replyMark = { chatId, at: Date.now() };
}

/** The mark of a reply, once: null when there is none or it is old. */
function takeReplyMark() {
    const mark = replyMark;
    replyMark = null;
    return mark && Date.now() - mark.at <= REPLY_MARK_LIFETIME_MS ? mark : null;
}

async function measureReply(prompt, isDryRun) {
    if (isDryRun) return;
    const mark = takeReplyMark();
    if (!mark || mark.chatId !== getCurrentChatId()) return;
    // Read now, before any wait: a Chat Completion count is the prompt manager's, which the next build replaces.
    const counts = promptCountsOf(prompt);
    const room = roomOf(counts);
    const promptTokens = await counts.promptTokens;
    const fullness = fullnessOf(promptTokens, room);
    lastMeasurement = { chatId: mark.chatId, promptTokens, room, fullness, isChatCompletion: counts.isChatCompletion };
    log.domain('injection', 'verbose', `[Compaction] Reply prompt: ${promptTokens} of ${room} tokens of room (${Math.round(fullness * 100)}%)`);
}

/**
 * Listen for the data each generation sends, and measure the ones the reply step marked: the fullness of the reply's
 * prompt, which decides whether a pass starts after it. Beside the "memory left out" warning, which listens to the same
 * event.
 */
export function setCompactionMeter() {
    eventSource.on(event_types.GENERATE_AFTER_DATA, (data, isDryRun) => {
        measuringNow = measureReply(data?.prompt ?? data?.input, isDryRun)
            .catch(error => log.warn('VectFox: measuring how full the reply\'s prompt was failed:', error));
    });
}

/**
 * The last reply's fullness in a chat, once a measurement under way has finished.
 * @param {string|null} chatId
 * @returns {Promise<Measurement|null>} null when no reply of this chat was measured since the page loaded or the last pass
 */
export async function measurementOf(chatId) {
    await measuringNow;
    return lastMeasurement && lastMeasurement.chatId === chatId ? lastMeasurement : null;
}

/** Forget the measurement: a pass committed, so the prompt it measured is no longer the prompt a reply will send. */
export function forgetMeasurement() {
    lastMeasurement = null;
}

// ---------------------------------------------------------------------------
// The pass going on
// ---------------------------------------------------------------------------

/**
 * @typedef {object} RunningPass
 * @property {string} chatId
 * @property {number} firstMessage - The first message it reads, counted from 1
 * @property {number} lastMessage - The last message it reads, counted from 1
 * @property {AbortController} controller - Stops it
 * @property {Promise<void>} ending - Settles when it ends, whatever way
 */

/** @type {RunningPass|null} */
let runningPass = null;

/**
 * Run a pass's work as the pass going on in a chat. The work gets a signal that stops it: its Cancel, and the chat
 * changing. Only one pass is tracked at a time.
 *
 * @param {{chatId: string, firstMessage: number, lastMessage: number}} pass
 * @param {(signal: AbortSignal) => Promise<void>} work
 * @returns {Promise<void>} The work's end; it rejects as the work does
 */
export function runTrackedPass({ chatId, firstMessage, lastMessage }, work) {
    const controller = new AbortController();
    const stopOnChatChange = () => controller.abort();
    eventSource.on(event_types.CHAT_CHANGED, stopOnChatChange);
    const ending = Promise.resolve().then(() => work(controller.signal)).finally(() => {
        eventSource.removeListener(event_types.CHAT_CHANGED, stopOnChatChange);
        if (runningPass?.ending === ending) runningPass = null;
    });
    runningPass = { chatId, firstMessage, lastMessage, controller, ending };
    return ending;
}

/**
 * The pass going on in a chat.
 * @param {string|null} chatId
 * @returns {RunningPass|null}
 */
export function runningPassOf(chatId) {
    return runningPass && runningPass.chatId === chatId ? runningPass : null;
}

/**
 * Wait for the pass going on in the open chat before a reply builds its blocks, with a notice that has a Cancel button.
 * There is no time limit. Cancel stops the pass, and the reply goes out with the last committed state; SillyTavern's
 * own Stop ends the wait and leaves the pass running.
 *
 * @returns {Promise<'none'|'finished'|'cancelled'|'stopped'>} none: no pass was going on; stopped: the generation was
 *   stopped, so the reply step has nothing left to do
 */
export async function waitForRunningPass() {
    const pass = runningPassOf(getCurrentChatId());
    if (!pass) return 'none';

    let outcome = 'finished';
    let stopWaiting;
    const waitEnded = new Promise((resolve) => { stopWaiting = resolve; });
    const onGenerationStopped = () => { outcome = 'stopped'; stopWaiting(); };
    eventSource.on(event_types.GENERATION_STOPPED, onGenerationStopped);

    const text = `Waiting for VectFox's memory pass to finish (messages ${pass.firstMessage}–${pass.lastMessage})…<br>${button({ text: 'Cancel' })}`;
    const toast = globalThis.toastr?.info(text, 'VectFox', { timeOut: 0, extendedTimeOut: 0, tapToDismiss: false, closeButton: false, escapeHtml: false });
    toast?.find?.('button').on('click', () => {
        outcome = 'cancelled';
        pass.controller.abort();
    });
    log.lifecycle(`[Compaction] The reply waits for the memory pass over messages ${pass.firstMessage}–${pass.lastMessage}`);

    try {
        await Promise.race([pass.ending.catch(() => {}), waitEnded]);
        // A pass cancelled finishes what it has on its way before the reply reads its state.
        if (outcome === 'cancelled') await pass.ending.catch(() => {});
    } finally {
        eventSource.removeListener(event_types.GENERATION_STOPPED, onGenerationStopped);
        if (toast) globalThis.toastr?.clear?.(toast);
    }
    return outcome;
}

// ---------------------------------------------------------------------------
// The pass record
// ---------------------------------------------------------------------------

/**
 * @typedef {object} PassRecord
 * @property {number} version
 * @property {string} registryKey - The collection in use when the pass committed
 * @property {string} summary - The rolling summary, through summaryThrough
 * @property {string|null} summaryThrough - Source hash of the last message the summary covers, null before the first
 * @property {number|null} [summaryThroughIndex] - Where that message stood in story order when the summary was written,
 *   counted from 0; records written before it was kept have none
 * @property {string} recap - The recap block's text, built at the commit
 * @property {string} committedAt - ISO time
 * @property {number} messagesCommitted - How many messages the pass committed
 */

/**
 * The pass record nearest the end of the chat that belongs to the collection in use: a record on a message, scanning
 * backwards. Deleting messages takes their records with them, so an earlier record takes over, as SillyTavern's own
 * summaries do. A branch copies the records up to its split, which a forked collection has read (isPassRecordValid).
 * Taken once per reply step.
 *
 * @param {string|null} registryKey - The collection in use; null finds nothing
 * @returns {{record: PassRecord, chatIndex: number, message: object}|null}
 */
export function findPassRecord(registryKey) {
    if (!registryKey) return null;
    const chat = chatMessages();
    let isMessageRead = null;
    for (let chatIndex = chat.length - 1; chatIndex >= 0; chatIndex--) {
        const record = chat[chatIndex]?.extra?.[PASS_RECORD_KEY];
        if (!record) continue;
        isMessageRead ??= messageReadCheckAsItStands(registryKey);
        if (isPassRecordValid(record, { registryKey, messageHashes: sourceMessageHashes(chat[chatIndex]), isMessageRead })) {
            return { record, chatIndex, message: chat[chatIndex] };
        }
    }
    return null;
}

/**
 * Write a pass record on a chat message and save the chat. The one write of a commit: nothing a reply reads changes
 * before it has saved.
 *
 * @param {object} message - The chat message that holds the record
 * @param {PassRecord} record
 * @returns {Promise<boolean>} false when the message left the chat meanwhile, so nothing was written
 */
export async function writePassRecord(message, record) {
    if (!chatMessages().includes(message)) return false;
    message.extra = { ...message.extra, [PASS_RECORD_KEY]: record };
    await getContext().saveChat();
    return true;
}
