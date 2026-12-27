// memory-cut-warning.js — A yellow toast when SillyTavern left VectFox's memory block or its summary and recap block out
// of the prompt it built, giving the Context Size to set. A block placed In chat travels in the chat history, and
// SillyTavern drops the chat history that does not fit the context without a word, so the AI would answer without the
// memory, and without the older messages Ghosting took out too. Checked once on every generation that sends a prompt,
// by the data it sends (GENERATE_AFTER_DATA), never on a dry run (a token count). Not by the prompt-ready events:
// another extension's own call through generateRaw sends them too, with a prompt of its own that never holds the
// memory.

import { EVENTBASE_PROMPT_TAG, SUMMARIZER_PROMPT_TAG } from '../../shared/constants.js';
import { eventSource, event_types } from '../../sillytavern/events.js';
import { log } from '../../sillytavern/log.js';
import { extension_prompts } from '../../sillytavern/prompt-injection.js';
import { blocksLeftOut, describeBlocksLeftOut, promptTextOf } from './memory-cut-warning-core.js';
import { promptCountsOf } from './prompt-counts.js';

const BLOCKS = [
    { tag: EVENTBASE_PROMPT_TAG, name: 'the memory block' },
    { tag: SUMMARIZER_PROMPT_TAG, name: 'the summary and recap block' },
];

/**
 * Warn when the prompt holds none of a block VectFox set for this generation. A quiet prompt and a turn VectFox skips
 * leave the blocks empty (clearInterceptorPrompts), so they never warn.
 */
async function warnOfBlocksLeftOut(prompt, isDryRun) {
    if (isDryRun) return;
    const blocks = BLOCKS.map(block => ({ name: block.name, text: String(extension_prompts[block.tag]?.value ?? '') }));
    const leftOut = blocksLeftOut(blocks, promptTextOf(prompt));
    if (!leftOut.length) return;
    const leftOutText = blocks.filter(block => leftOut.includes(block.name)).map(block => block.text.trim()).join('\n');
    const counts = promptCountsOf(prompt);
    const [promptTokens, leftOutTokens] = await Promise.all([counts.promptTokens, counts.countText(leftOutText)]);
    const text = describeBlocksLeftOut({ ...counts, promptTokens, leftOutTokens });
    log.warn(`VectFox: SillyTavern left ${leftOut.join(' and ')} out of this prompt (${leftOutTokens} tokens). It counted the prompt it built at ${promptTokens} tokens, `
        + `with Context Size ${counts.contextTokens} and Response length ${counts.responseTokens} tokens. ${text}`);
    toastr.warning(text, 'VectFox: memory left out', { timeOut: 20000, extendedTimeOut: 10000 });
}

/** The check, run beside the generation: the counts can take a server call, and the generation never waits for them. */
function checkPrompt(prompt, isDryRun) {
    warnOfBlocksLeftOut(prompt, isDryRun).catch(error => log.warn('VectFox: checking whether the prompt holds the memory failed:', error));
}

/**
 * Listen for the data each generation sends: its prompt is Chat Completion's list of messages or a Text Completion
 * string, under `prompt`, or under `input` for NovelAI.
 */
export function setMemoryCutWarning() {
    eventSource.on(event_types.GENERATE_AFTER_DATA, (data, isDryRun) => checkPrompt(data?.prompt ?? data?.input, isDryRun));
}
