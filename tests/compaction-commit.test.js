/**
 * Committing a pass (src/features/eventbase/compaction-commit.js): where the boundary lands, the summary and recap the
 * record holds, and all or nothing: a stopped pass, one that moved no boundary and one whose message left the chat write
 * no record, while a failed summary still commits with the previous one.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    chat: [],
    places: [],
    isRead: vi.fn(() => false),
    findPassRecord: vi.fn(() => null),
    writePassRecord: vi.fn(async () => true),
    forgetMeasurement: vi.fn(),
    updateRollingSummary: vi.fn(),
    buildSummarizerInjection: vi.fn(async () => ({ text: 'RECAP', count: 1 })),
}));

vi.mock('../src/sillytavern/log.js', () => ({ log: { warn() {}, error() {}, domain() {}, trace() {}, verbose() {}, lifecycle() {} } }));
vi.mock('../src/shared/chat-messages.js', () => ({
    chatMessages: () => mocks.chat,
    openChatStoryOrder: () => ({ messages: mocks.chat, places: mocks.places }),
}));
vi.mock('../src/features/eventbase/compaction.js', () => ({
    findPassRecord: mocks.findPassRecord,
    writePassRecord: mocks.writePassRecord,
    forgetMeasurement: mocks.forgetMeasurement,
}));
vi.mock('../src/features/eventbase/eventbase-chat-collections.js', () => ({ collectionInUse: vi.fn(() => ({ collection: { registryKey: 'k' } })) }));
vi.mock('../src/features/eventbase/eventbase-store.js', () => ({ messageReadCheckOf: () => mocks.isRead }));
vi.mock('../src/features/eventbase/eventbase-workflow.js', () => ({ SETTLE_LAG_MESSAGE_COUNT: 2 }));
vi.mock('../src/features/eventbase/rolling-summary.js', async () => {
    const { hashSourceMessage } = await import('../src/features/eventbase/eventbase-message-hash.js');
    return { summaryHashOf: message => String(hashSourceMessage(message)), updateRollingSummary: mocks.updateRollingSummary };
});
vi.mock('../src/features/eventbase/summarizer-injection.js', () => ({ buildSummarizerInjection: mocks.buildSummarizerInjection }));

import { PASS_RECORD_VERSION } from '../src/features/eventbase/compaction-core.js';
import { hashSourceMessage, sourceMessageHashes } from '../src/features/eventbase/eventbase-message-hash.js';
import { commitPass, nextBoundaryOf, rebuildRecap, rebuildSummary } from '../src/features/eventbase/compaction-commit.js';

const COLLECTION = { registryKey: 'k' };
const SETTINGS = {};
const say = (mes, index) => ({ mes, is_user: index % 2 === 0, name: index % 2 === 0 ? 'You' : 'Rin', send_date: `day ${index}` });
/** Opens a chat of `count` messages, one story message each, the first `readCount` of them read by the collection. */
const openChat = (count, readCount, { places = null } = {}) => {
    mocks.chat = Array.from({ length: count }, (_, index) => say(`m${index}`, index));
    mocks.places = places ?? mocks.chat.map((_, index) => ({ isSummary: false, start: index, end: index + 1 }));
    readFirst(readCount);
};
const readFirst = (readCount) => {
    const hashes = new Set(mocks.chat.slice(0, readCount).flatMap(message => sourceMessageHashes(message).map(String)));
    mocks.isRead.mockImplementation(hash => hashes.has(String(hash)));
};
const storyOrder = () => ({ messages: mocks.chat, places: mocks.places });
const hashOf = message => String(hashSourceMessage(message));

beforeEach(() => {
    mocks.findPassRecord.mockReset().mockReturnValue(null);
    mocks.writePassRecord.mockReset().mockResolvedValue(true);
    mocks.forgetMeasurement.mockReset();
    mocks.buildSummarizerInjection.mockClear();
    mocks.updateRollingSummary.mockReset().mockImplementation(async ({ summary, summaryThrough, messages }) => ({
        summary: `${summary}+${messages.length}`,
        summaryThrough: messages.length ? hashOf(messages.at(-1)) : summaryThrough,
        throughMessage: messages.at(-1) ?? null,
        isFailed: false,
        error: null,
    }));
});

describe('nextBoundaryOf', () => {
    it('is the newest message every story message up to which is read, leaving the latest exchange out', () => {
        openChat(10, 10);
        expect(nextBoundaryOf(storyOrder(), 'k', null)).toEqual({ chatIndex: 7, storyEnd: 8, startStory: 0 });
    });

    it('stops at the first message that is not read', () => {
        openChat(10, 5);
        expect(nextBoundaryOf(storyOrder(), 'k', null)).toEqual({ chatIndex: 4, storyEnd: 5, startStory: 0 });
    });

    it('starts after the old boundary, and has none when it has not moved', () => {
        openChat(10, 10);
        const previous = { chatIndex: 3 };
        expect(nextBoundaryOf(storyOrder(), 'k', previous)).toEqual({ chatIndex: 7, storyEnd: 8, startStory: 4 });
        openChat(10, 4);
        expect(nextBoundaryOf(storyOrder(), 'k', previous)).toBeNull();
    });

    it('has none in a chat no longer than the latest exchange', () => {
        openChat(2, 2);
        expect(nextBoundaryOf(storyOrder(), 'k', null)).toBeNull();
    });

    it('never ends on a message with no text, and a summary ends it only when all its messages are read', () => {
        // Chat message 2 is a summary standing for story messages 2 to 5; chat message 1 has no text.
        openChat(8, 0, {
            places: [
                { isSummary: false, start: 0, end: 1 }, { isSummary: false, start: 1, end: 1 }, { isSummary: true, start: 1, end: 4 },
                { isSummary: false, start: 4, end: 5 }, { isSummary: false, start: 5, end: 6 }, { isSummary: false, start: 6, end: 7 },
                { isSummary: false, start: 7, end: 8 }, { isSummary: false, start: 8, end: 9 },
            ],
        });
        mocks.chat.push(say('extra', 8));
        // The story's messages here are the chat's messages 0 to 8 as they stand; read the first 3.
        readFirst(3);
        expect(nextBoundaryOf(storyOrder(), 'k', null)).toEqual({ chatIndex: 0, storyEnd: 1, startStory: 0 });
        readFirst(4);
        expect(nextBoundaryOf(storyOrder(), 'k', null)).toEqual({ chatIndex: 2, storyEnd: 4, startStory: 0 });
    });
});

describe('commitPass', () => {
    it('writes the record on the boundary message: summary, recap, how many messages, and the collection', async () => {
        openChat(10, 10);
        const result = await commitPass({ settings: SETTINGS, collection: COLLECTION });
        expect(result).toEqual({ isCommitted: true, reason: 'committed', messagesCommitted: 8, isSummaryFailed: false });
        expect(mocks.writePassRecord).toHaveBeenCalledTimes(1);
        const [message, record] = mocks.writePassRecord.mock.calls[0];
        expect(message).toBe(mocks.chat[7]);
        expect(record).toMatchObject({
            version: PASS_RECORD_VERSION, registryKey: 'k', summary: '+8', summaryThrough: hashOf(mocks.chat[7]), recap: 'RECAP', messagesCommitted: 8,
        });
        expect(Number.isNaN(Date.parse(record.committedAt))).toBe(false);
        expect(mocks.forgetMeasurement).toHaveBeenCalledTimes(1);
    });

    it('summarizes only the messages after what the previous summary covers, from the previous summary', async () => {
        openChat(12, 12);
        mocks.findPassRecord.mockReturnValue({ chatIndex: 5, record: { summary: 'before', summaryThrough: hashOf(mocks.chat[5]) } });
        const result = await commitPass({ settings: SETTINGS, collection: COLLECTION });
        expect(result.messagesCommitted).toBe(4);
        const call = mocks.updateRollingSummary.mock.calls[0][0];
        expect(call.summary).toBe('before');
        expect(call.messages).toEqual(mocks.chat.slice(6, 10));
        expect(mocks.writePassRecord.mock.calls[0][1].summary).toBe('before+4');
    });

    it('keeps where the summary now ends, so the next pass finds it by its position', async () => {
        openChat(12, 12);
        mocks.findPassRecord.mockReturnValue({ chatIndex: 5, record: { summary: 'before', summaryThrough: hashOf(mocks.chat[5]), summaryThroughIndex: 5 } });
        await commitPass({ settings: SETTINGS, collection: COLLECTION });
        expect(mocks.writePassRecord.mock.calls[0][1]).toMatchObject({ summaryThrough: hashOf(mocks.chat[9]), summaryThroughIndex: 9 });
    });

    it('summarizes only this pass\'s messages when the message the summary ends on was said before too', async () => {
        openChat(12, 12);
        // Message 1 says what message 5 does, by the same speaker: they hash the same.
        mocks.chat[1] = { ...mocks.chat[5] };
        readFirst(12);
        mocks.findPassRecord.mockReturnValue({ chatIndex: 5, record: { summary: 'before', summaryThrough: hashOf(mocks.chat[5]), summaryThroughIndex: 5 } });
        await commitPass({ settings: SETTINGS, collection: COLLECTION });
        expect(mocks.updateRollingSummary.mock.calls[0][0].messages).toEqual(mocks.chat.slice(6, 10));

        // A record written before positions were kept finds it the same way, searching back from the old boundary.
        mocks.updateRollingSummary.mockClear();
        mocks.findPassRecord.mockReturnValue({ chatIndex: 5, record: { summary: 'before', summaryThrough: hashOf(mocks.chat[5]) } });
        await commitPass({ settings: SETTINGS, collection: COLLECTION });
        expect(mocks.updateRollingSummary.mock.calls[0][0].messages).toEqual(mocks.chat.slice(6, 10));
    });

    it('keeps the previous position when no summary call worked', async () => {
        openChat(10, 10);
        mocks.findPassRecord.mockReturnValue({ chatIndex: 3, record: { summary: 'kept', summaryThrough: hashOf(mocks.chat[3]), summaryThroughIndex: 3 } });
        mocks.updateRollingSummary.mockResolvedValue({ summary: 'kept', summaryThrough: hashOf(mocks.chat[3]), throughMessage: null, isFailed: true, error: new Error('down') });
        await commitPass({ settings: SETTINGS, collection: COLLECTION });
        expect(mocks.writePassRecord.mock.calls[0][1]).toMatchObject({ summaryThrough: hashOf(mocks.chat[3]), summaryThroughIndex: 3 });
    });

    it('summarizes from the chat\'s start when the previous record has no summary yet', async () => {
        openChat(12, 12);
        mocks.findPassRecord.mockReturnValue({ chatIndex: 5, record: { summary: '', summaryThrough: null } });
        await commitPass({ settings: SETTINGS, collection: COLLECTION });
        expect(mocks.updateRollingSummary.mock.calls[0][0].messages).toEqual(mocks.chat.slice(0, 10));
    });

    it('still commits when the summary fails, keeping the previous summary and what it covers', async () => {
        openChat(10, 10);
        mocks.findPassRecord.mockReturnValue({ chatIndex: 3, record: { summary: 'kept', summaryThrough: hashOf(mocks.chat[3]) } });
        mocks.updateRollingSummary.mockResolvedValue({ summary: 'kept', summaryThrough: hashOf(mocks.chat[3]), isFailed: true, error: new Error('down') });
        const result = await commitPass({ settings: SETTINGS, collection: COLLECTION });
        expect(result).toMatchObject({ isCommitted: true, isSummaryFailed: true });
        expect(mocks.writePassRecord.mock.calls[0][1]).toMatchObject({ summary: 'kept', summaryThrough: hashOf(mocks.chat[3]) });
    });

    it('commits nothing when the boundary has not moved', async () => {
        openChat(10, 0);
        expect(await commitPass({ settings: SETTINGS, collection: COLLECTION })).toEqual({ isCommitted: false, reason: 'not-moved', messagesCommitted: 0, isSummaryFailed: false });
        expect(mocks.updateRollingSummary).not.toHaveBeenCalled();
        expect(mocks.writePassRecord).not.toHaveBeenCalled();
    });

    it('commits nothing for a pass that was stopped, before, during the summary or during the recap', async () => {
        openChat(10, 10);
        const stopped = new AbortController();
        stopped.abort();
        expect((await commitPass({ settings: SETTINGS, collection: COLLECTION, signal: stopped.signal })).reason).toBe('stopped');
        expect(mocks.updateRollingSummary).not.toHaveBeenCalled();

        const duringSummary = new AbortController();
        mocks.updateRollingSummary.mockImplementationOnce(async () => { duringSummary.abort(); return { summary: 's', summaryThrough: null, isFailed: false, error: null }; });
        expect((await commitPass({ settings: SETTINGS, collection: COLLECTION, signal: duringSummary.signal })).reason).toBe('stopped');
        expect(mocks.buildSummarizerInjection).not.toHaveBeenCalled();

        const duringRecap = new AbortController();
        mocks.buildSummarizerInjection.mockImplementationOnce(async () => { duringRecap.abort(); return { text: 'R', count: 1 }; });
        expect((await commitPass({ settings: SETTINGS, collection: COLLECTION, signal: duringRecap.signal })).reason).toBe('stopped');
        expect(mocks.writePassRecord).not.toHaveBeenCalled();
        expect(mocks.forgetMeasurement).not.toHaveBeenCalled();
    });

    it('commits nothing when the boundary message left the chat meanwhile', async () => {
        openChat(10, 10);
        mocks.writePassRecord.mockResolvedValue(false);
        expect(await commitPass({ settings: SETTINGS, collection: COLLECTION })).toMatchObject({ isCommitted: false, reason: 'message-left' });
        expect(mocks.forgetMeasurement).not.toHaveBeenCalled();
    });
});

describe('rebuildRecap', () => {
    it('writes the new recap into the newest record, the summary as it was', async () => {
        openChat(6, 6);
        const message = mocks.chat[3];
        mocks.findPassRecord.mockReturnValue({ chatIndex: 3, message, record: { summary: 'S', recap: 'old' } });
        expect(await rebuildRecap(SETTINGS, COLLECTION)).toBe(true);
        expect(mocks.writePassRecord).toHaveBeenCalledWith(message, { summary: 'S', recap: 'RECAP' });
    });

    it('changes nothing with no record, or a recap that did not change', async () => {
        expect(await rebuildRecap(SETTINGS, COLLECTION)).toBe(false);
        mocks.findPassRecord.mockReturnValue({ chatIndex: 3, message: {}, record: { summary: 'S', recap: 'RECAP' } });
        expect(await rebuildRecap(SETTINGS, COLLECTION)).toBe(false);
        expect(mocks.writePassRecord).not.toHaveBeenCalled();
    });
});

describe('rebuildSummary', () => {
    it('summarizes the chat from its first message up to the boundary and writes it into the newest record', async () => {
        openChat(10, 10);
        const message = mocks.chat[5];
        mocks.findPassRecord.mockReturnValue({ chatIndex: 5, message, record: { summary: 'old', summaryThrough: 'x', recap: 'R' } });
        expect(await rebuildSummary(SETTINGS, COLLECTION)).toEqual({ isRebuilt: true, reason: 'rebuilt' });
        const call = mocks.updateRollingSummary.mock.calls[0][0];
        expect(call).toMatchObject({ summary: '', summaryThrough: null, isProgressShown: true });
        expect(call.messages).toEqual(mocks.chat.slice(0, 6));
        expect(mocks.writePassRecord).toHaveBeenCalledWith(message, { summary: '+6', summaryThrough: hashOf(mocks.chat[5]), summaryThroughIndex: 5, recap: 'R' });
    });

    it('says there is no record to rebuild into, and changes nothing when the calls fail', async () => {
        expect(await rebuildSummary(SETTINGS, COLLECTION)).toEqual({ isRebuilt: false, reason: 'no-record' });
        openChat(10, 10);
        mocks.findPassRecord.mockReturnValue({ chatIndex: 5, message: mocks.chat[5], record: { summary: 'old' } });
        mocks.updateRollingSummary.mockResolvedValue({ summary: '', summaryThrough: null, isFailed: true, error: new Error('down') });
        expect(await rebuildSummary(SETTINGS, COLLECTION)).toEqual({ isRebuilt: false, reason: 'failed' });
        expect(mocks.writePassRecord).not.toHaveBeenCalled();
    });
});
