/**
 * The rolling summary's pure logic (src/features/eventbase/rolling-summary-core.js): filling the prompt, splitting the
 * messages into calls, finding what the summary has still to cover, and running the calls so a failure keeps the
 * summary the last call that worked made.
 */
import { describe, expect, it, vi } from 'vitest';
import {
    DEFAULT_ROLLING_SUMMARY_PROMPT, fillSummaryPrompt, messagesAfterSummary, runSummaryCalls, splitIntoCalls,
} from '../src/features/eventbase/rolling-summary-core.js';

describe('fillSummaryPrompt', () => {
    it('fills {{words}}, {{summary}} and {{messages}} wherever each stands', () => {
        expect(fillSummaryPrompt({ prompt: '{{messages}} / {{summary}} / {{words}} / {{words}}', words: 300, summary: 'S', messages: 'M' }))
            .toBe('M / S / 300 / 300');
    });

    it('reads a summary that does not exist yet as "(none yet)"', () => {
        expect(fillSummaryPrompt({ prompt: '[{{summary}}]', words: 1, summary: '  ', messages: 'M' })).toBe('[(none yet)]');
        expect(fillSummaryPrompt({ prompt: '[{{summary}}]', words: 1, messages: 'M' })).toBe('[(none yet)]');
    });

    it('uses the default prompt while the setting is empty', () => {
        const filled = fillSummaryPrompt({ prompt: ' ', words: 250, summary: 'S', messages: 'MSG' });
        expect(filled).toContain('250 words');
        expect(filled).toContain('<summary>\nS\n</summary>');
        expect(filled).toContain('<messages>\nMSG\n</messages>');
        expect(DEFAULT_ROLLING_SUMMARY_PROMPT).toContain('{{messages}}');
    });

    it('puts the summary and the messages in as they are, a pattern in them included', () => {
        const filled = fillSummaryPrompt({ prompt: '{{summary}}|{{messages}}', words: 5, summary: 'a {{words}} b $&', messages: '{{summary}} $1' });
        expect(filled).toBe('a {{words}} b $&|{{summary}} $1');
    });
});

describe('splitIntoCalls', () => {
    it('splits in order into calls of at most the size, the last one shorter', () => {
        expect(splitIntoCalls([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    });

    it('makes no call of nothing, and reads an unusable size as 1', () => {
        expect(splitIntoCalls([], 3)).toEqual([]);
        expect(splitIntoCalls([1, 2], 0)).toEqual([[1], [2]]);
        expect(splitIntoCalls([1, 2], Number.NaN)).toEqual([[1], [2]]);
        expect(splitIntoCalls([1, 2, 3], 2.9)).toEqual([[1, 2], [3]]);
    });
});

describe('messagesAfterSummary', () => {
    const messages = ['a', 'b', 'c', 'd'];
    const hashOf = message => `h-${message}`;

    it('gives the messages after the one the summary covers through, looked for before the old boundary', () => {
        expect(messagesAfterSummary(messages, 'h-b', hashOf, 4)).toEqual(['c', 'd']);
        expect(messagesAfterSummary(messages, 'h-d', hashOf, 4)).toEqual([]);
    });

    describe('with a message the chat says twice', () => {
        // Two identical messages by the same speaker hash the same, as a "Continue." said again does.
        const twice = ['go', 'a', 'go', 'b', 'c'];

        it('takes the one at the position the record kept, not the first with that hash', () => {
            expect(messagesAfterSummary(twice, 'h-go', hashOf, 3, 2)).toEqual(['b', 'c']);
        });

        it('takes the nearest before the old boundary when the position no longer holds it, as after a deletion', () => {
            expect(messagesAfterSummary(twice, 'h-go', hashOf, 3, 1)).toEqual(['b', 'c']);
            expect(messagesAfterSummary(twice, 'h-go', hashOf, 3)).toEqual(['b', 'c']);
        });

        it('never takes one at or after the old boundary, which the summary cannot cover yet', () => {
            expect(messagesAfterSummary(twice, 'h-go', hashOf, 2)).toEqual(['a', 'go', 'b', 'c']);
            expect(messagesAfterSummary(twice, 'h-go', hashOf, 2, 2)).toEqual(['a', 'go', 'b', 'c']);
        });
    });

    it('gives the messages from the fallback start when the summary covers none yet, or its last message is gone', () => {
        expect(messagesAfterSummary(messages, null, hashOf)).toEqual(messages);
        expect(messagesAfterSummary(messages, null, hashOf, 2)).toEqual(['c', 'd']);
        expect(messagesAfterSummary(messages, 'h-gone', hashOf, 1)).toEqual(['b', 'c', 'd']);
    });
});

describe('runSummaryCalls', () => {
    const hashOf = message => `h-${message}`;

    it('makes each answer the base of the next call, and covers through the last message', async () => {
        const callModel = vi.fn(async ({ summary, messages }) => `${summary}+${messages.join('')}`);
        const onProgress = vi.fn();
        const result = await runSummaryCalls({ summary: 'S', summaryThrough: null, calls: [['a', 'b'], ['c']], callModel, hashOf, onProgress });
        expect(callModel.mock.calls.map(([call]) => call)).toEqual([{ summary: 'S', messages: ['a', 'b'] }, { summary: 'S+ab', messages: ['c'] }]);
        expect(result).toEqual({ summary: 'S+ab+c', summaryThrough: 'h-c', throughMessage: 'c', isFailed: false, error: null });
        expect(onProgress.mock.calls).toEqual([[1, 2], [2, 2]]);
    });

    it('keeps the summary of the last call that worked when a call fails, so nothing is lost', async () => {
        const failure = new Error('model down');
        const callModel = vi.fn()
            .mockResolvedValueOnce('first')
            .mockRejectedValueOnce(failure);
        const result = await runSummaryCalls({ summary: 'S', summaryThrough: 'h-0', calls: [['a'], ['b'], ['c']], callModel, hashOf });
        expect(result).toEqual({ summary: 'first', summaryThrough: 'h-a', throughMessage: 'a', isFailed: true, error: failure });
        expect(callModel).toHaveBeenCalledTimes(2);
    });

    it('keeps the previous summary when the first call fails or answers nothing', async () => {
        const failed = await runSummaryCalls({ summary: 'S', summaryThrough: 'h-0', calls: [['a']], callModel: async () => '  ', hashOf });
        expect(failed).toMatchObject({ summary: 'S', summaryThrough: 'h-0', isFailed: true });
        expect(failed.error.message).toBe('The model answered with no summary.');
    });

    it('stops at an aborted signal before the next call', async () => {
        const controller = new AbortController();
        const callModel = vi.fn(async () => { controller.abort(); return 'one'; });
        const result = await runSummaryCalls({ summary: '', summaryThrough: null, calls: [['a'], ['b']], callModel, hashOf, signal: controller.signal });
        expect(callModel).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({ summary: 'one', summaryThrough: 'h-a', isFailed: true });
    });

    it('is done with no calls, the summary as it was', async () => {
        expect(await runSummaryCalls({ summary: 'S', summaryThrough: 'h-x', calls: [], callModel: vi.fn(), hashOf }))
            .toEqual({ summary: 'S', summaryThrough: 'h-x', throughMessage: null, isFailed: false, error: null });
    });
});
