/**
 * The decisions of a compaction pass (src/features/eventbase/compaction-core.js): the room, fullness, whether a pass
 * starts, how far it reads, and whether a pass record belongs to the collection in use.
 */
import { describe, expect, it } from 'vitest';
import {
    HELD_BACK_MESSAGE_COUNT, PASS_RECORD_VERSION, compactionPercentsOf, decidePass, describeTooBig, fullnessOf,
    isPassRecordValid, roomOf, topBlockTextOf, watermarkRange,
} from '../src/features/eventbase/compaction-core.js';

describe('roomOf', () => {
    it('is Context Size less Response length, for Chat Completion and Text Completion alike', () => {
        expect(roomOf({ contextTokens: 150000, responseTokens: 65535 })).toBe(84465);
        expect(roomOf({ contextTokens: 8192, responseTokens: 512 })).toBe(7680);
    });

    it('is 0 when a size is unknown or the response leaves no room', () => {
        expect(roomOf({ contextTokens: Number.NaN, responseTokens: 512 })).toBe(0);
        expect(roomOf({ contextTokens: 512, responseTokens: 512 })).toBe(0);
        expect(roomOf({ contextTokens: 100, responseTokens: 512 })).toBe(0);
    });
});

describe('fullnessOf and the threshold', () => {
    const percents = compactionPercentsOf({ compaction_threshold_percent: 75 });
    const decide = fullness => decidePass({
        measurement: { chatId: 'a', fullness }, chatId: 'a', thresholdPercent: percents.thresholdPercent,
        trigger: 'MESSAGE_RECEIVED', hasRecord: false, readCount: 40, windowSize: 2,
    });

    it('divides the prompt by the room', () => {
        expect(fullnessOf(7500, 10000)).toBe(0.75);
        expect(fullnessOf(5, 0)).toBeNaN();
        expect(fullnessOf(Number.NaN, 100)).toBeNaN();
    });

    it('starts a pass at the threshold and above it, and not below', () => {
        expect(decide(fullnessOf(7499, 10000)).reason).toBe('below-threshold');
        expect(decide(fullnessOf(7500, 10000)).isStarting).toBe(true);
        expect(decide(fullnessOf(9000, 10000)).isStarting).toBe(true);
    });
});

describe('compactionPercentsOf', () => {
    it('uses the defaults, 75 and 35', () => {
        expect(compactionPercentsOf({})).toEqual({ thresholdPercent: 75, watermarkPercent: 35 });
    });

    it('holds each to its range', () => {
        expect(compactionPercentsOf({ compaction_threshold_percent: 5, compaction_watermark_percent: 1 })).toEqual({ thresholdPercent: 20, watermarkPercent: 5 });
        expect(compactionPercentsOf({ compaction_threshold_percent: 500, compaction_watermark_percent: 500 }).watermarkPercent).toBe(90);
    });

    it('keeps the watermark at least 10 points under the threshold', () => {
        expect(compactionPercentsOf({ compaction_threshold_percent: 50, compaction_watermark_percent: 60 })).toEqual({ thresholdPercent: 50, watermarkPercent: 40 });
    });
});

describe('watermarkRange', () => {
    const range = (messageTokens, watermarkTokens) => watermarkRange({ messageTokens, watermarkTokens });

    it('keeps the newest messages that fit, with the held-back exchange', () => {
        // 10 messages of 100 tokens; the watermark holds 400: the exchange plus two more stay.
        const result = range(Array(10).fill(100), 400);
        expect(result.tailStart).toBe(6);
        expect(result.readCount).toBe(6);
        expect(result.tailTokens).toBe(400);
    });

    it('reads fewer messages when the messages are short', () => {
        expect(range(Array(10).fill(10), 400).readCount).toBe(0);
        expect(range(Array(10).fill(10), 55).readCount).toBe(5);
    });

    it('stops at a long message that does not fit, and keeps what is newer', () => {
        const result = range([100, 100, 900, 50, 50, 50, 50], 250);
        expect(result.tailStart).toBe(3);
        expect(result.readCount).toBe(3);
    });

    it('reads everything unread but the held-back exchange when the watermark is smaller than the exchange', () => {
        const result = range(Array(6).fill(500), 100);
        expect(result.readCount).toBe(6 - HELD_BACK_MESSAGE_COUNT);
    });

    it('reads nothing when nothing, or no more than the exchange, is unread', () => {
        expect(range([], 1000).readCount).toBe(0);
        expect(range([100, 100], 1000).readCount).toBe(0);
        expect(range([100], 1000).readCount).toBe(0);
    });
});

describe('decidePass', () => {
    const base = {
        measurement: { chatId: 'a', fullness: 0.9 }, chatId: 'a', thresholdPercent: 75, trigger: 'MESSAGE_RECEIVED',
        hasRecord: false, readCount: 10, windowSize: 2,
    };

    it('starts when every condition holds', () => {
        expect(decidePass(base)).toEqual({ isStarting: true, reason: 'start' });
    });

    it('waits for a measurement of this chat', () => {
        expect(decidePass({ ...base, measurement: null }).reason).toBe('not-measured');
        expect(decidePass({ ...base, chatId: 'b' }).reason).toBe('not-measured');
        expect(decidePass({ ...base, measurement: { chatId: 'a', fullness: Number.NaN } }).reason).toBe('not-measured');
    });

    it('starts only after a reply arrived', () => {
        expect(decidePass({ ...base, trigger: 'MESSAGE_SENT' }).reason).toBe('not-after-reply');
        expect(decidePass({ ...base, trigger: null }).reason).toBe('not-after-reply');
    });

    it('needs a whole window to read', () => {
        expect(decidePass({ ...base, readCount: 1 }).reason).toBe('nothing-to-read');
        expect(decidePass({ ...base, readCount: 2 }).isStarting).toBe(true);
    });

    it('is the thrashing guard once a pass has committed and still nothing can be read', () => {
        expect(decidePass({ ...base, hasRecord: true, readCount: 0 }).reason).toBe('too-big');
        expect(decidePass({ ...base, hasRecord: true, readCount: 4 }).isStarting).toBe(true);
    });

    it('says the measured percentages in the notice', () => {
        const text = describeTooBig({ fullness: 0.913 }, { thresholdPercent: 75, watermarkPercent: 35 });
        expect(text).toContain('91%');
        expect(text).toContain('75%');
        expect(text).toContain('35%');
    });
});

describe('isPassRecordValid', () => {
    const record = { version: PASS_RECORD_VERSION, registryKey: 'qdrant:vf_eventbase_one' };
    const none = () => false;

    it('is valid in the collection it was written to', () => {
        expect(isPassRecordValid(record, { registryKey: 'qdrant:vf_eventbase_one', messageHashes: ['1'], isMessageRead: none })).toBe(true);
    });

    it('is valid in a fork that has read the record\'s message', () => {
        expect(isPassRecordValid(record, { registryKey: 'qdrant:vf_eventbase_fork', messageHashes: ['1', '2'], isMessageRead: hash => hash === '2' })).toBe(true);
    });

    it('is not valid in an unrelated collection that has not read its message', () => {
        expect(isPassRecordValid(record, { registryKey: 'qdrant:vf_eventbase_other', messageHashes: ['1'], isMessageRead: none })).toBe(false);
    });

    it('is not valid when it is missing, or of another version', () => {
        expect(isPassRecordValid(undefined, { registryKey: 'x', messageHashes: ['1'], isMessageRead: () => true })).toBe(false);
        expect(isPassRecordValid({ ...record, version: 2 }, { registryKey: 'qdrant:vf_eventbase_one', messageHashes: ['1'], isMessageRead: () => true })).toBe(false);
    });
});

describe('topBlockTextOf', () => {
    it('puts the summary in the default template, a blank line, then the recap', () => {
        expect(topBlockTextOf({ summary: 'They sailed.', recap: '- #3: A' })).toBe('[Summary: They sailed.]\n\n- #3: A');
    });

    it('fills the template it is given, once, and the default while it is empty', () => {
        expect(topBlockTextOf({ summary: 'S', recap: 'R', template: 'So far: {{summary}}' })).toBe('So far: S\n\nR');
        expect(topBlockTextOf({ summary: 'S', recap: 'R', template: '   ' })).toBe('[Summary: S]\n\nR');
    });

    it('puts a summary in whole when it holds a replacement pattern', () => {
        expect(topBlockTextOf({ summary: 'costs $& and $1', recap: '' })).toBe('[Summary: costs $& and $1]');
    });

    it('is the part there is when the other is empty, and empty when both are', () => {
        expect(topBlockTextOf({ summary: '', recap: 'R' })).toBe('R');
        expect(topBlockTextOf({ summary: 'S', recap: '  ' })).toBe('[Summary: S]');
        expect(topBlockTextOf({ summary: undefined, recap: null })).toBe('');
    });
});
