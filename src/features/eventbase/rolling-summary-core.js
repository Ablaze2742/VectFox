/**
 * ============================================================================
 * ROLLING SUMMARY — pure logic
 * ============================================================================
 * The summary each memory pass updates (plans/compaction.md): it is made from the previous summary and the messages the
 * pass committed, in calls of at most "Messages per call" messages, each call's answer the base of the next. This file
 * fills the prompt, splits the messages into calls and runs the calls over a model it is handed, so a failure that keeps
 * the previous summary is tested without a model. rolling-summary.js sends the calls.
 * ============================================================================
 */

/** The default prompt of "Prompt" on the ChatHistory page's Rolling summary card. */
export const DEFAULT_ROLLING_SUMMARY_PROMPT = `Below is the story's summary so far, then the messages that come after it. Write an updated summary of the whole
story: keep what still matters from the summary, add the important facts and events from the messages, and drop
details that no longer matter. Write it in the language the messages are written in. Limit it to {{words}} words or
less. Write only the summary.

<summary>
{{summary}}
</summary>

<messages>
{{messages}}
</messages>`;

/** What {{summary}} reads as before any summary exists. */
const NO_SUMMARY_YET = '(none yet)';

/**
 * Fill a summary prompt: {{words}}, {{summary}} and {{messages}}, each wherever it stands. A prompt that is empty is the
 * default. The summary and the messages go in as they are, whatever they hold, `{{words}}` among them.
 *
 * @param {{prompt?: string, words: number, summary?: string, messages: string}} parts
 * @returns {string}
 */
export function fillSummaryPrompt({ prompt, words, summary, messages }) {
    const template = String(prompt ?? '').trim() ? prompt : DEFAULT_ROLLING_SUMMARY_PROMPT;
    const values = { words: String(words), summary: String(summary ?? '').trim() || NO_SUMMARY_YET, messages };
    return template.replace(/\{\{(words|summary|messages)\}\}/g, (_match, name) => values[name]);
}

/**
 * Split items into calls of at most `perCall` each, in order.
 * @template T
 * @param {T[]} items
 * @param {number} perCall - At least 1
 * @returns {T[][]}
 */
export function splitIntoCalls(items, perCall) {
    const size = Math.max(1, Math.floor(Number(perCall)) || 1);
    const calls = [];
    for (let start = 0; start < items.length; start += size) calls.push(items.slice(start, start + size));
    return calls;
}

/**
 * The messages the summary has still to cover: those after the one it covers through, found by its hash. When that
 * message is not in the list, as after it was edited or deleted, the messages from `fallbackStart` on.
 *
 * @template T
 * @param {T[]} messages - In story order, from the first the summary might still lack
 * @param {string|null} summaryThrough - Source hash of the last message the summary covers
 * @param {(message: T) => string} hashOf
 * @param {number} fallbackStart - Where to start when summaryThrough is not found
 * @returns {T[]}
 */
export function messagesAfterSummary(messages, summaryThrough, hashOf, fallbackStart = 0) {
    if (summaryThrough == null) return messages.slice(fallbackStart);
    const index = messages.findIndex(message => hashOf(message) === summaryThrough);
    return messages.slice(index < 0 ? fallbackStart : index + 1);
}

/**
 * Run the summary calls over a model. Each call gets the summary so far and its messages, and its answer is the summary
 * for the next. A call that fails, or answers nothing, stops the run, and the result keeps the summary and the
 * `summaryThrough` of the last call that worked, so the next pass summarizes from there and nothing is lost.
 *
 * @template T
 * @param {object} run
 * @param {string} run.summary - The summary before these calls
 * @param {string|null} run.summaryThrough - What it covers through
 * @param {T[][]} run.calls - The messages of each call (splitIntoCalls)
 * @param {(call: {summary: string, messages: T[]}) => Promise<string>} run.callModel - Answers the new summary
 * @param {(message: T) => string} run.hashOf
 * @param {(doneCount: number, totalCount: number) => void} [run.onProgress]
 * @param {AbortSignal|null} [run.signal]
 * @returns {Promise<{summary: string, summaryThrough: string|null, isFailed: boolean, error: Error|null}>}
 */
export async function runSummaryCalls({ summary, summaryThrough, calls, callModel, hashOf, onProgress = () => {}, signal = null }) {
    let current = { summary, summaryThrough };
    for (const [index, messages] of calls.entries()) {
        if (signal?.aborted) return { ...current, isFailed: true, error: new Error('Stopped') };
        try {
            const answer = String(await callModel({ summary: current.summary, messages })).trim();
            if (!answer) throw new Error('The model answered with no summary.');
            current = { summary: answer, summaryThrough: hashOf(messages[messages.length - 1]) };
        } catch (error) {
            return { ...current, isFailed: true, error };
        }
        onProgress(index + 1, calls.length);
    }
    return { ...current, isFailed: false, error: null };
}
