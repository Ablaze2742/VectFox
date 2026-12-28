/**
 * The calls of the rolling summary (plans/compaction.md): each memory pass updates it from the previous summary and the
 * messages the pass committed, on the EventBase model's connection, in calls of "Messages per call" messages. The
 * pure parts (the prompt, the split into calls, a failure keeping the previous summary) are in rolling-summary-core.js.
 */
import { log } from '../../sillytavern/log.js';
import { progressTracker } from '../../shared/progress-tracker.js';
import { callEventBaseModel, messageExcerptOf } from './eventbase-extractor.js';
import { hashSourceMessage } from './eventbase-message-hash.js';
import { fillSummaryPrompt, runSummaryCalls, splitIntoCalls } from './rolling-summary-core.js';

/** The hash a summary's "covered through" holds for a message. */
export const summaryHashOf = message => String(hashSourceMessage(message));

/** The messages of a call, written as the extraction windows write them: each speaker's name, then Text Cleaning's text. */
function excerptOfCall(messages) {
    return messages.map((message) => {
        const { speaker, text } = messageExcerptOf(message);
        return `${speaker}: ${text}`;
    }).join('\n\n');
}

/**
 * Update the rolling summary with messages, in calls of at most "Messages per call". A call that fails keeps the summary
 * the calls before it made (or the previous one), and says why.
 *
 * @param {object} update
 * @param {object} update.settings - VectFox settings
 * @param {string} update.summary - The previous summary, '' before the first
 * @param {string|null} update.summaryThrough - Source hash of the last message it covers, null before the first
 * @param {object[]} update.messages - The messages to add, in story order
 * @param {AbortSignal|null} [update.signal] - Stops the calls
 * @param {boolean} [update.isProgressShown] - Show the calls on the progress panel, as the pass shows its windows
 * @returns {Promise<{summary: string, summaryThrough: string|null, throughMessage: object|null, isFailed: boolean, error: Error|null}>}
 *   throughMessage: the last message the summary now covers, when a call of this update worked; null otherwise
 */
export async function updateRollingSummary({ settings, summary, summaryThrough, messages, signal = null, isProgressShown = false }) {
    const withText = messages.filter(message => messageExcerptOf(message).text);
    if (!withText.length) return { summary, summaryThrough, throughMessage: null, isFailed: false, error: null };

    const perCall = Math.max(1, Math.min(250, Math.floor(Number(settings.rolling_summary_messages_per_call)) || 40));
    const words = Math.max(25, Math.min(1000, Math.floor(Number(settings.rolling_summary_words)) || 200));
    const maxTokens = Math.max(0, Math.floor(Number(settings.rolling_summary_response_length)) || 0);
    const calls = splitIntoCalls(withText, perCall);
    log.lifecycle(`[RollingSummary] Summarizing ${withText.length} message(s) in ${calls.length} call(s)`);

    if (isProgressShown) progressTracker.show('Rolling summary', calls.length, 'Calls', { unitLabel: 'Messages' });
    const result = await runSummaryCalls({
        summary,
        summaryThrough,
        calls,
        hashOf: summaryHashOf,
        signal,
        onProgress: (done, total) => {
            if (isProgressShown) progressTracker.updateProgress(done, `Summary call ${done}/${total}`);
        },
        callModel: call => callEventBaseModel(
            fillSummaryPrompt({ prompt: settings.rolling_summary_prompt, words, summary: call.summary, messages: excerptOfCall(call.messages) }),
            settings,
            { maxTokens, signal },
        ),
    });
    if (isProgressShown) progressTracker.complete(!result.isFailed, result.isFailed ? 'The summary stopped' : 'The summary is up to date');
    if (result.isFailed) log.warn('[RollingSummary] The summary call failed, so the previous summary stays:', result.error);
    return result;
}
