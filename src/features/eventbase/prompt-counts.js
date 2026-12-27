// prompt-counts.js — SillyTavern's token counts of a prompt it is sending: the Context Size and Response length it
// budgets by, the prompt's own count, and a counter for other text by the same tokenizer. The one place that reads them,
// for the "memory left out" warning and for the fullness a memory pass starts at (compaction.js).

import { amount_gen, max_context, oai_settings } from '../../sillytavern/connection-settings.js';
import { countTokensOpenAIAsync, getTokenCountAsync, promptManager } from '../../sillytavern/tokenizers.js';

/**
 * The token counts a prompt's checks need. A Chat Completion prompt's count is the prompt manager's, the one SillyTavern
 * spent its budget by: another extension can change the prompt after that, so a count of the prompt handed over can
 * differ. It is read here, before any wait, as the next build replaces it, so call this as the prompt arrives.
 *
 * @param {string|object[]} prompt - Chat Completion's list of messages, or a Text Completion string
 * @returns {{isChatCompletion: boolean, contextTokens: number, responseTokens: number, promptTokens: Promise<number>,
 *   countText: (text: string) => Promise<number>}}
 *   countText counts a text as the prompt's own tokenizer does, as a system message for Chat Completion
 */
export function promptCountsOf(prompt) {
    if (Array.isArray(prompt)) {
        const promptTokens = Number(promptManager?.tokenUsage ?? NaN);
        return {
            isChatCompletion: true,
            contextTokens: Number(oai_settings.openai_max_context),
            responseTokens: Number(oai_settings.openai_max_tokens),
            promptTokens: Promise.resolve(promptTokens),
            countText: text => countTokensOpenAIAsync({ role: 'system', content: text }, true),
        };
    }
    return {
        isChatCompletion: false,
        contextTokens: Number(max_context),
        responseTokens: Number(amount_gen),
        promptTokens: getTokenCountAsync(prompt),
        countText: text => getTokenCountAsync(text),
    };
}

/**
 * A counter for text by the tokenizer a measured prompt used, for the messages a pass weighs against the watermark.
 *
 * @param {boolean} isChatCompletion - The mode the prompt was measured in
 * @returns {(text: string) => Promise<number>}
 */
export function tokenCounterOf(isChatCompletion) {
    return isChatCompletion
        ? text => countTokensOpenAIAsync({ role: 'system', content: text }, true)
        : text => getTokenCountAsync(text);
}
