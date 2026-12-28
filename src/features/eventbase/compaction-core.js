/**
 * ============================================================================
 * COMPACTION — pure logic
 * ============================================================================
 * VectFox reads a chat only when the prompt gets full, then takes everything it read out of the prompt at once
 * (plans/compaction.md). This file holds the decisions of that cycle that need no SillyTavern, so they are tested
 * alone: SillyTavern's room for the prompt, how full the last reply's prompt was, whether a pass starts, how far it
 * reads, and whether a pass record belongs to the collection in use. compaction.js reads the chat and the settings and
 * carries them out.
 *
 * Terms. Room: the tokens SillyTavern leaves for the prompt, Context Size less Response length. Fullness: the last
 * reply's prompt tokens over the room. Threshold: the fullness at which a pass starts. Watermark: how much of the room
 * the unread messages may fill once a pass has read the rest.
 * ============================================================================
 */
import { isMessageKnown } from './eventbase-message-hash.js';

/** The key of a pass record on a chat message's `extra`. */
export const PASS_RECORD_KEY = 'vectfox_pass';

/** The version a pass record is written at. */
export const PASS_RECORD_VERSION = 1;

/** The latest exchange, user message and reply, which a pass always holds back (the settle lag). */
export const HELD_BACK_MESSAGE_COUNT = 2;

/** The least gap, in points of the room, the settings keep between the threshold and the watermark. */
export const MIN_THRESHOLD_GAP_PERCENT = 10;

const THRESHOLD_RANGE = Object.freeze({ min: 20, max: 100, fallback: 75 });
const WATERMARK_RANGE = Object.freeze({ min: 5, max: 90, fallback: 35 });

function clampedPercent(value, { min, max, fallback }) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback;
}

/**
 * The threshold and the watermark the settings give, as percentages of the room, each held to its range, and the
 * watermark held at least MIN_THRESHOLD_GAP_PERCENT below the threshold, as the settings panel keeps them.
 *
 * @param {{compaction_threshold_percent?: number, compaction_watermark_percent?: number}} settings
 * @returns {{thresholdPercent: number, watermarkPercent: number}}
 */
export function compactionPercentsOf(settings) {
    const thresholdPercent = clampedPercent(settings?.compaction_threshold_percent, THRESHOLD_RANGE);
    const watermarkPercent = Math.min(
        clampedPercent(settings?.compaction_watermark_percent, WATERMARK_RANGE),
        thresholdPercent - MIN_THRESHOLD_GAP_PERCENT,
    );
    return { thresholdPercent, watermarkPercent };
}

/**
 * SillyTavern's room for the prompt: Context Size less Response length.
 *
 * @param {{contextTokens: number, responseTokens: number}} sizes - In tokens, as the connection's settings give them
 * @returns {number} 0 when either is unknown or the response leaves no room
 */
export function roomOf({ contextTokens, responseTokens }) {
    const room = Number(contextTokens) - Number(responseTokens);
    return Number.isFinite(room) && room > 0 ? room : 0;
}

/**
 * How full the room was: a prompt's tokens over the room.
 *
 * @param {number} promptTokens
 * @param {number} room - From roomOf
 * @returns {number} 0 to above 1; NaN when the prompt's count or the room is unknown
 */
export function fullnessOf(promptTokens, room) {
    const tokens = Number(promptTokens);
    if (!Number.isFinite(tokens) || tokens < 0 || !(room > 0)) return Number.NaN;
    return tokens / room;
}

/**
 * How far a pass reads. The unread messages are walked from the newest back: the held-back exchange stays, and every
 * message before it stays too while the tail still fits in the watermark. The pass reads the messages before the tail.
 *
 * @param {object} unread
 * @param {number[]} unread.messageTokens - Each unread message's tokens, oldest first: the messages after the boundary
 * @param {number} unread.watermarkTokens - The watermark in tokens
 * @param {number} [unread.heldBackCount] - How many of the newest messages stay whatever they weigh
 * @returns {{readCount: number, tailStart: number, tailTokens: number}} readCount: how many of the oldest unread
 *   messages the pass reads; tailStart: the index in messageTokens where the messages that stay begin
 */
export function watermarkRange({ messageTokens, watermarkTokens, heldBackCount = HELD_BACK_MESSAGE_COUNT }) {
    const heldFrom = Math.max(0, messageTokens.length - heldBackCount);
    let tailStart = heldFrom;
    let tailTokens = 0;
    for (let index = heldFrom; index < messageTokens.length; index++) tailTokens += messageTokens[index];
    for (let index = heldFrom - 1; index >= 0; index--) {
        if (tailTokens + messageTokens[index] > watermarkTokens) break;
        tailTokens += messageTokens[index];
        tailStart = index;
    }
    return { readCount: tailStart, tailStart, tailTokens };
}

/**
 * The first unread stretch of story messages from `startIndex` up to `endIndex`: from the first message the collection
 * has not read to `endIndex`. A pass reads its windows from the collection's auto-sync start marker on, and only a run
 * that is not auto-sync reads a window before it, so a pass reads the stretch before the marker this way first. A
 * collection made before memory passes can hold unread messages there, as one whose auto-sync skipped a backlog or
 * whose older window failed, and a commit cannot move the boundary past an unread message. Also what the notice of a
 * boundary that did not move names.
 *
 * @param {object} chat
 * @param {number} chat.startIndex - The first story message after the boundary, counted from 0
 * @param {number} chat.endIndex - Where to stop looking, exclusive, counted from 0
 * @param {(index: number) => boolean} chat.isStoryMessageRead - Whether the collection has read a story message
 * @returns {{startFromMessage: number, endAtMessage: number}|null} The stretch, counted from 1 as a run takes it; null
 *   when every message there is read
 */
export function unreadStretchOf({ startIndex, endIndex, isStoryMessageRead }) {
    for (let index = Math.max(0, startIndex); index < endIndex; index++) {
        if (!isStoryMessageRead(index)) return { startFromMessage: index + 1, endAtMessage: endIndex };
    }
    return null;
}

/**
 * Whether a pass starts now, and if not, why. A pass starts when the last reply's prompt reached the threshold, the
 * reply that crossed it has arrived, and there is at least one whole window to read before the watermark's tail.
 * `too-big` is the thrashing guard: a pass has committed, the prompt is still at the threshold, and the watermark
 * leaves nothing to read, so the parts VectFox does not manage are too big by themselves.
 *
 * @param {object} state
 * @param {{chatId: string, fullness: number}|null} state.measurement - The last reply's, as measured
 * @param {string|null} state.chatId - The open chat
 * @param {number} state.thresholdPercent
 * @param {string|null} state.trigger - The SillyTavern event that scheduled the sync
 * @param {boolean} state.hasRecord - A pass has committed in this chat
 * @param {number} state.readCount - How many messages a pass would read (watermarkRange)
 * @param {number} state.windowSize - Messages in a window
 * @returns {{isStarting: boolean, reason: 'start'|'not-measured'|'below-threshold'|'not-after-reply'|'nothing-to-read'|'too-big'}}
 */
export function decidePass({ measurement, chatId, thresholdPercent, trigger, hasRecord, readCount, windowSize }) {
    const no = reason => ({ isStarting: false, reason });
    if (!measurement || !chatId || measurement.chatId !== chatId || !Number.isFinite(measurement.fullness)) return no('not-measured');
    if (measurement.fullness * 100 < thresholdPercent) return no('below-threshold');
    if (trigger !== 'MESSAGE_RECEIVED') return no('not-after-reply');
    if (readCount < windowSize) return no(hasRecord ? 'too-big' : 'nothing-to-read');
    return { isStarting: true, reason: 'start' };
}

/**
 * The notice that the parts of the prompt VectFox does not manage are too big for passes to help.
 *
 * @param {{fullness: number}} measurement
 * @param {{thresholdPercent: number, watermarkPercent: number}} percents
 * @returns {string}
 */
export function describeTooBig(measurement, { thresholdPercent, watermarkPercent }) {
    const measured = Math.round(measurement.fullness * 100);
    return `The last prompt filled ${measured}% of the room SillyTavern leaves for it, at or above the ${thresholdPercent}% `
        + `where VectFox starts a memory pass, and no pass can leave unread messages under ${watermarkPercent}% of it: the system prompt, `
        + 'lorebook entries and other parts VectFox does not manage fill too much by themselves. VectFox starts no more passes for this chat until '
        + 'that changes. Raise Context Size, or raise "Start a pass at" on the AutoSync page.';
}

/**
 * Whether a pass record belongs to the collection in use: written to it, or, on a branch whose collection was forked
 * from its parent's, a collection that has read the record's message (the fork copies the shared messages' events).
 *
 * @param {object|null|undefined} record - A message's `extra.vectfox_pass`
 * @param {object} inUse
 * @param {string} inUse.registryKey - The collection in use
 * @param {Array<number|string>} inUse.messageHashes - The hashes of the message that holds the record
 * @param {(hash: string) => boolean} inUse.isMessageRead - Whether the collection in use has read a message hash
 * @returns {boolean}
 */
export function isPassRecordValid(record, { registryKey, messageHashes, isMessageRead }) {
    if (!record || typeof record !== 'object' || record.version !== PASS_RECORD_VERSION) return false;
    if (record.registryKey === registryKey) return true;
    return isMessageKnown(messageHashes, isMessageRead);
}

/** How the rolling summary sits in the prompt when the setting is empty: SillyTavern's Summarize extension's template. */
export const DEFAULT_SUMMARY_TEMPLATE = '[Summary: {{summary}}]';

/**
 * The text of the block at the top of the chat history: the summary in its template, a blank line, then the recap. Either
 * part may be empty, and with both empty so is the block.
 *
 * @param {{summary?: string, recap?: string, template?: string}} parts
 * @returns {string}
 */
export function topBlockTextOf({ summary, recap, template }) {
    const parts = [];
    const summaryText = String(summary ?? '').trim();
    if (summaryText) parts.push((String(template ?? '').trim() ? template : DEFAULT_SUMMARY_TEMPLATE).replace('{{summary}}', () => summaryText));
    const recapText = String(recap ?? '').trim();
    if (recapText) parts.push(recapText);
    return parts.join('\n\n');
}
