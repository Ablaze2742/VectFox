/**
 * The memory pass (runAutoSync, src/features/eventbase/eventbase-chat-sync.js; plans/compaction.md): it starts after a
 * reply whose prompt reached the threshold, reads from the boundary to the tail that fits in the watermark, and commits;
 * it asks the one route (collectionInUse, §2.2 and D18 of InternalProject/Vectfox/plans/executed/vectfox-multi-collection-per-chat.md)
 * and writes the collection it gives, unless that one's passes are paused. With none in use it writes nothing, and says
 * so in red for each pass due. A model the provider no longer knows pauses the collection in use alone. It runs one pass
 * at a time, one asked for meanwhile joining the pass going on, and a pass the user cancels commits nothing.
 *
 * The module's SillyTavern wrappers and its EventBase and backend imports are stubbed; the route is a stub that gives
 * what each test sets, and the last reply's measurement is what each test sets.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    chat: [],
    inUse: null,
    measurement: null,
    record: null,
    isPrepared: true,
    marker: undefined,
    unfinishedCount: 0,
    // Whether the collection has read a message hash; every message, unless a test says otherwise.
    isRead: () => true,
    runEventBaseIngestion: vi.fn(async () => ({ eventsExtracted: 0, windowsProcessed: 0, windowsSkipped: 0 })),
    commitPass: vi.fn(async () => ({ isCommitted: true, reason: 'committed', messagesCommitted: 7, isSummaryFailed: false })),
    showNoCollectionInUse: vi.fn(),
    pauseCollectionAutoSync: vi.fn(),
    notifyInvalidModel: vi.fn(),
    prepareChatForPass: vi.fn(async () => ({ isReady: mocks.isPrepared })),
    log: { error: vi.fn(), warn: vi.fn(), lifecycle: vi.fn(), verbose: vi.fn(), trace: vi.fn(), enabled: () => false },
}));

vi.mock('../src/sillytavern/chat.js', () => ({ getContext: vi.fn(() => ({ chat: mocks.chat })), getCurrentChatId: vi.fn(() => 'chat-1') }));
vi.mock('../src/sillytavern/generation.js', () => ({ is_send_press: false }));
vi.mock('../src/sillytavern/log.js', () => ({ log: mocks.log }));
vi.mock('../src/sillytavern/settings.js', () => ({ extension_settings: { vectfox: {} } }));
vi.mock('../src/shared/collection-ids.js', () => ({ getChatUUID: vi.fn(() => 'uuid-1') }));
vi.mock('../src/shared/model-config-notifier.js', () => ({
    isInvalidModelConfigError: error => error?.code === 'invalid_model_config',
    notifyInvalidModel: mocks.notifyInvalidModel,
}));
vi.mock('../src/shared/progress-tracker.js', () => ({ progressTracker: { complete: vi.fn() } }));
vi.mock('../src/features/vector-backend/index.js', () => ({ isBackendAvailable: vi.fn(async () => true) }));
vi.mock('../src/features/eventbase/eventbase-chat-collections.js', () => ({
    collectionInUse: vi.fn(() => mocks.inUse),
    showNoCollectionInUse: mocks.showNoCollectionInUse,
}));
vi.mock('../src/features/eventbase/eventbase-store.js', () => ({
    pauseCollectionAutoSync: mocks.pauseCollectionAutoSync,
    getAutoSyncMarker: vi.fn(() => mocks.marker),
    messageReadCheckAsItStands: vi.fn(() => hash => mocks.isRead(hash)),
}));
vi.mock('../src/features/eventbase/eventbase-workflow.js', () => ({
    EVENT_WINDOWS_UNREAD: 'event_windows_unread', runEventBaseIngestion: mocks.runEventBaseIngestion,
    countUnfinishedWindows: vi.fn(() => mocks.unfinishedCount),
    getAutoSyncWindowSize: vi.fn(() => 2), getChatAutoSyncStatus: vi.fn(), notifyUnfinishedWindows: vi.fn(),
}));
vi.mock('../src/features/eventbase/eventbase-pass-setup.js', () => ({ prepareChatForPass: mocks.prepareChatForPass }));
vi.mock('../src/features/eventbase/compaction-commit.js', () => ({ commitPass: mocks.commitPass, rebuildRecap: vi.fn() }));
// One token a character, so a test sets a message's weight by its length.
vi.mock('../src/features/eventbase/prompt-counts.js', () => ({ tokenCounterOf: () => async text => text.length }));
vi.mock('../src/features/eventbase/compaction.js', () => ({
    measurementOf: vi.fn(async () => mocks.measurement),
    findPassRecord: vi.fn(() => mocks.record),
    // The pass runs at once, under a signal the test can abort through mocks.controller.
    runTrackedPass: vi.fn((pass, work) => work(mocks.controller.signal)),
}));

const { runAutoSync } = await import('../src/features/eventbase/eventbase-chat-sync.js');
const { collectionInUse } = await import('../src/features/eventbase/eventbase-chat-collections.js');
const { getChatUUID } = await import('../src/shared/collection-ids.js');
const { sourceMessageHashes } = await import('../src/features/eventbase/eventbase-message-hash.js');

const SETTINGS = { enabled: true, vector_backend: 'qdrant' };
const collection = (registryKey, isAutoSyncPaused = false) => ({ registryKey, collectionId: registryKey.slice(7), isAutoSyncPaused, isLockedHere: false, isPaused: false });
const FIRST = collection('qdrant:vf_eventbase_first');
const LATER = collection('qdrant:vf_eventbase_later');

/** A reply whose prompt filled a share of a 1000-token room. */
const measured = fullness => ({ chatId: 'chat-1', promptTokens: fullness * 1000, room: 1000, fullness, isChatCompletion: true });

/** A chat of `count` messages of 100 tokens each. */
const heavyChat = count => Array.from({ length: count }, (_, index) => ({ mes: `${index}`.padEnd(100, '.') }));

/** Make the collection read every message of the chat but those at the given indexes. */
function leaveUnread(...indexes) {
    const unread = new Set(indexes.flatMap(index => sourceMessageHashes(mocks.chat[index])));
    mocks.isRead = hash => !unread.has(hash);
}

beforeEach(() => {
    vi.clearAllMocks();
    getChatUUID.mockReturnValue('uuid-1');
    mocks.controller = new AbortController();
    mocks.chat.splice(0, mocks.chat.length, ...heavyChat(10));
    mocks.measurement = measured(0.9);
    mocks.record = null;
    mocks.isPrepared = true;
    mocks.marker = undefined;
    mocks.unfinishedCount = 0;
    mocks.isRead = () => true;
    mocks.runEventBaseIngestion.mockImplementation(async () => ({ eventsExtracted: 0, windowsProcessed: 0, windowsSkipped: 0 }));
    const inUse = { ...FIRST, isLockedHere: true };
    mocks.inUse = { collection: inUse, reason: null, collections: [inUse], lockedElsewhere: [] };
    globalThis.toastr = { warning: vi.fn() };
});

describe('the messages a pass reads', () => {
    it('are the open chat in story order: those with text, a summary a message source answers for as its messages', async () => {
        const { setMessageSource } = await import('../src/shared/chat-messages.js');
        const kept = [{ mes: 'The gate is shut.' }, { mes: 'Open it.' }];
        mocks.chat.splice(0, mocks.chat.length, { mes: 'They argued at the gate.', stands: kept }, { mes: '' }, ...heavyChat(8));
        setMessageSource(message => (message.stands ? { owner: 'Gate Summaries', originals: message.stands } : null));
        try {
            await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        } finally {
            setMessageSource(null);
        }
        expect(mocks.runEventBaseIngestion.mock.calls[0][0].messages).toEqual([...kept, ...heavyChat(8)]);
    });
});

describe('unread messages a pass\'s own windows never reach', () => {
    // A collection made before memory passes can hold unread messages before its auto-sync start marker, from which a
    // pass's windows start; the boundary cannot move past an unread message, so the chat would never leave the prompt.
    it('are read first, as a manual run reads them, from the first unread message to the marker, then the pass reads on', async () => {
        mocks.marker = 5;
        leaveUnread(2);
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.runEventBaseIngestion).toHaveBeenCalledTimes(2);
        const [catchUp, pass] = mocks.runEventBaseIngestion.mock.calls.map(([options]) => options);
        expect(catchUp).toEqual(expect.objectContaining({
            startFromMessage: 3, endAtMessage: 5, collectionIdOverride: 'vf_eventbase_first', windowSizeOverride: 2, windowOverlapOverride: 0,
        }));
        expect(catchUp.isAutoSync).toBeFalsy();
        expect(pass).toEqual(expect.objectContaining({ isAutoSync: true, endAtMessage: 7 }));
        expect(pass.startFromMessage).toBeUndefined();
        expect(mocks.commitPass).toHaveBeenCalledTimes(1);
    });

    it('stop at where the pass ends, when the marker lies past it', async () => {
        mocks.marker = 9;
        leaveUnread(1);
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.runEventBaseIngestion.mock.calls[0][0]).toEqual(expect.objectContaining({ startFromMessage: 2, endAtMessage: 7 }));
    });

    it('are not looked for when every message before the marker is read, or the collection has no marker', async () => {
        mocks.marker = 5;
        leaveUnread(6);
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        mocks.marker = undefined;
        leaveUnread(2);
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.runEventBaseIngestion).toHaveBeenCalledTimes(2);
        expect(mocks.runEventBaseIngestion.mock.calls.every(([options]) => options.isAutoSync === true)).toBe(true);
    });

    it('end the pass when their reading is cancelled: the pass reads nothing more and commits nothing', async () => {
        mocks.marker = 5;
        leaveUnread(2);
        mocks.runEventBaseIngestion.mockImplementationOnce(async () => {
            mocks.controller.abort();
            return { eventsExtracted: 0, windowsProcessed: 0, windowsSkipped: 0 };
        });
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.runEventBaseIngestion).toHaveBeenCalledTimes(1);
        expect(mocks.commitPass).not.toHaveBeenCalled();
    });
});

describe('a pass that could not move the boundary', () => {
    const NOT_MOVED = { isCommitted: false, reason: 'not-moved', messagesCommitted: 0, isSummaryFailed: false };

    it('says once a chat, in a yellow toast, which message is not read, until a pass commits', async () => {
        // A chat of its own: what a chat was told is kept across passes.
        getChatUUID.mockReturnValue('uuid-stuck-1');
        leaveUnread(4);
        mocks.commitPass.mockResolvedValue(NOT_MOVED);
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(globalThis.toastr.warning).toHaveBeenCalledTimes(1);
        expect(globalThis.toastr.warning.mock.calls[0][0]).toMatch(/^Message 5 is not read yet/);

        mocks.commitPass.mockResolvedValueOnce({ isCommitted: true, reason: 'committed', messagesCommitted: 7, isSummaryFailed: false });
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(globalThis.toastr.warning).toHaveBeenCalledTimes(2);
    });

    it('says nothing more when the pass already said which windows it left undone, or every message it reached is read', async () => {
        getChatUUID.mockReturnValue('uuid-stuck-2');
        mocks.commitPass.mockResolvedValue(NOT_MOVED);
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        leaveUnread(4);
        mocks.unfinishedCount = 1;
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(globalThis.toastr.warning).not.toHaveBeenCalled();
    });
});

describe('when a pass starts', () => {
    it('reads from the start of the chat to the tail that fits in the watermark: the latest exchange stays whatever it weighs', async () => {
        // 10 messages of 100 tokens; the watermark is 35% of 1000 = 350 tokens: the tail holds the latest 3, so 7 are read.
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.runEventBaseIngestion).toHaveBeenCalledWith(expect.objectContaining({
            isAutoSync: true, collectionIdOverride: 'vf_eventbase_first', endAtMessage: 7, windowSizeOverride: 2, windowOverlapOverride: 0,
        }));
        expect(mocks.commitPass).toHaveBeenCalledWith(expect.objectContaining({ collection: expect.objectContaining({ registryKey: FIRST.registryKey }) }));
    });

    it('reads from the boundary on, after the message that holds the newest pass record', async () => {
        mocks.chat.splice(0, mocks.chat.length, ...heavyChat(14));
        mocks.record = { record: { messagesCommitted: 4 }, chatIndex: 3 };
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        // The boundary's message ends at 4; of the 10 after it, the tail is 3, so 7 are read: up to message 11.
        expect(mocks.runEventBaseIngestion.mock.calls[0][0].endAtMessage).toBe(11);
    });

    it('starts after the reply that crossed the threshold only: not on the user\'s message, nor below the threshold, nor before a reply was measured', async () => {
        await runAutoSync(SETTINGS, 'MESSAGE_SENT');
        mocks.measurement = measured(0.74);
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        mocks.measurement = null;
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        mocks.measurement = { ...measured(0.9), chatId: 'another-chat' };
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.runEventBaseIngestion).not.toHaveBeenCalled();
        // A short chat gets no collection either: nothing is asked of the chat before a pass is due.
        expect(mocks.prepareChatForPass).not.toHaveBeenCalled();
    });

    it('starts at the threshold the settings give', async () => {
        mocks.measurement = measured(0.5);
        await runAutoSync({ ...SETTINGS, compaction_threshold_percent: 50 }, 'MESSAGE_RECEIVED');
        expect(mocks.runEventBaseIngestion).toHaveBeenCalledTimes(1);
    });

    it('starts nothing while VectFox is off', async () => {
        await runAutoSync({ ...SETTINGS, enabled: false }, 'MESSAGE_RECEIVED');
        expect(mocks.runEventBaseIngestion).not.toHaveBeenCalled();
    });

    it('reads nothing when the chat is too short to leave a whole window before the tail', async () => {
        mocks.chat.splice(0, mocks.chat.length, ...heavyChat(4));
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.runEventBaseIngestion).not.toHaveBeenCalled();
    });

    it('says once a chat, in a yellow toast, that what VectFox does not manage fills the prompt, when a pass has run and the watermark leaves nothing to read', async () => {
        getChatUUID.mockReturnValue('uuid-too-big');
        mocks.chat.splice(0, mocks.chat.length, ...heavyChat(14));
        mocks.record = { record: { messagesCommitted: 10 }, chatIndex: 11 };
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.runEventBaseIngestion).not.toHaveBeenCalled();
        expect(globalThis.toastr.warning).toHaveBeenCalledTimes(1);
        expect(globalThis.toastr.warning.mock.calls[0][0]).toContain('the system prompt, lorebook entries and other parts VectFox does not manage');
    });

    it('starts no pass when the chat declines the collection it needs', async () => {
        mocks.isPrepared = false;
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.runEventBaseIngestion).not.toHaveBeenCalled();
    });
});

describe('a pass and the collection in use', () => {
    it('asks the one route for the open chat, and writes the collection it gives', async () => {
        const inUse = { ...LATER, isLockedHere: true };
        mocks.inUse = { collection: inUse, reason: null, collections: [FIRST, inUse], lockedElsewhere: [] };
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(collectionInUse).toHaveBeenCalledWith(SETTINGS, { chatUUID: 'uuid-1', chatId: 'chat-1' });
        expect(mocks.runEventBaseIngestion).toHaveBeenCalledWith(expect.objectContaining({ collectionIdOverride: 'vf_eventbase_later', isAutoSync: true }));
        expect(mocks.showNoCollectionInUse).not.toHaveBeenCalled();
    });

    it("writes nothing while the collection in use has its passes paused, a pause on another of the chat's collections counting for nothing", async () => {
        const inUse = { ...collection('qdrant:vf_eventbase_later', true), isLockedHere: true };
        mocks.inUse = { collection: inUse, reason: null, collections: [FIRST, inUse], lockedElsewhere: [] };
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.runEventBaseIngestion).not.toHaveBeenCalled();
        expect(mocks.showNoCollectionInUse).not.toHaveBeenCalled();

        mocks.inUse = { collection: { ...LATER, isLockedHere: true }, reason: null, collections: [collection('qdrant:vf_eventbase_first', true), LATER], lockedElsewhere: [] };
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.runEventBaseIngestion).toHaveBeenCalledTimes(1);
    });

    it('writes nothing with none in use, and says so in red for each pass due', async () => {
        mocks.inUse = { collection: null, reason: 'none-in-use', collections: [FIRST, LATER], lockedElsewhere: [] };
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.runEventBaseIngestion).not.toHaveBeenCalled();
        expect(mocks.showNoCollectionInUse).toHaveBeenCalledWith(mocks.inUse, 'the memory pass wrote nothing');
    });

    it('says so too for one that is locked here on the other backend', async () => {
        mocks.inUse = { collection: null, reason: 'other-backend', collections: [], lockedElsewhere: [collection('vectra:vf_eventbase_first')] };
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.showNoCollectionInUse).toHaveBeenCalledTimes(1);
    });

    it('lets the first pass of a chat with no collection make its own, and reads into it', async () => {
        mocks.inUse = { collection: null, reason: 'no-collection', collections: [], lockedElsewhere: [] };
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.prepareChatForPass).toHaveBeenCalledTimes(1);
        expect(mocks.showNoCollectionInUse).not.toHaveBeenCalled();
        expect(mocks.runEventBaseIngestion).toHaveBeenCalledWith(expect.objectContaining({ collectionIdOverride: null, isAutoSync: true }));
    });

    it('pauses the collection in use alone when the provider no longer knows the model, committing nothing', async () => {
        const inUse = { ...LATER, isLockedHere: true };
        mocks.inUse = { collection: inUse, reason: null, collections: [FIRST, inUse], lockedElsewhere: [] };
        mocks.runEventBaseIngestion.mockRejectedValueOnce(Object.assign(new Error('model not found'), { code: 'invalid_model_config' }));
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.notifyInvalidModel).toHaveBeenCalledWith('model not found');
        expect(mocks.pauseCollectionAutoSync).toHaveBeenCalledTimes(1);
        expect(mocks.pauseCollectionAutoSync).toHaveBeenCalledWith('qdrant:vf_eventbase_later');
        expect(mocks.commitPass).not.toHaveBeenCalled();
    });
});

describe('what a pass commits', () => {
    it('commits after its windows are read, and says nothing when the summary worked', async () => {
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.commitPass).toHaveBeenCalledTimes(1);
        expect(globalThis.toastr.warning).not.toHaveBeenCalled();
    });

    it('commits nothing once the user cancelled it', async () => {
        mocks.runEventBaseIngestion.mockImplementation(async () => {
            mocks.controller.abort();
            return { eventsExtracted: 0, windowsProcessed: 0, windowsSkipped: 0 };
        });
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.commitPass).not.toHaveBeenCalled();
    });

    it('commits nothing when its windows could not be read back, the next pass trying again', async () => {
        mocks.runEventBaseIngestion.mockRejectedValueOnce(Object.assign(new Error('windows unread'), { code: 'event_windows_unread', problem: 'timeout' }));
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.commitPass).not.toHaveBeenCalled();
        expect(mocks.log.warn).toHaveBeenCalled();
    });

    it('says once a chat, in a yellow toast, that the rolling summary failed although the messages were committed', async () => {
        getChatUUID.mockReturnValue('uuid-summary-failed');
        mocks.commitPass.mockResolvedValue({ isCommitted: true, reason: 'committed', messagesCommitted: 7, isSummaryFailed: true });
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(globalThis.toastr.warning).toHaveBeenCalledTimes(1);
        expect(globalThis.toastr.warning.mock.calls[0][0]).toContain('the rolling summary failed');
    });

    it('logs a commit that failed and leaves the messages in the prompt', async () => {
        mocks.commitPass.mockRejectedValueOnce(new Error('the chat could not be saved'));
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.log.error).toHaveBeenCalled();
    });

    it('pauses the collection when the model the summary calls is one the provider no longer knows', async () => {
        mocks.commitPass.mockRejectedValueOnce(Object.assign(new Error('model not found'), { code: 'invalid_model_config' }));
        await runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        expect(mocks.notifyInvalidModel).toHaveBeenCalledWith('model not found');
        expect(mocks.pauseCollectionAutoSync).toHaveBeenCalledWith(FIRST.registryKey);
    });
});

describe('one pass at a time', () => {
    /** Holds runEventBaseIngestion until the test ends it, and counts its runs. */
    function holdIngestion() {
        const ends = [];
        mocks.runEventBaseIngestion.mockImplementation(() => new Promise((resolve, reject) => {
            ends.push({ resolve: () => resolve({ eventsExtracted: 1, windowsProcessed: 1, windowsSkipped: 0 }), reject });
        }));
        return ends;
    }

    it('joins the pass going on, and starts a new one once it ends', async () => {
        const ends = holdIngestion();
        const first = runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        const joined = runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        await vi.waitFor(() => expect(mocks.runEventBaseIngestion).toHaveBeenCalledTimes(1));
        expect(joined).toBe(first);
        ends[0].resolve();
        await first;
        const next = runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        await vi.waitFor(() => expect(mocks.runEventBaseIngestion).toHaveBeenCalledTimes(2));
        ends[1].resolve();
        await next;
    });

    it('starts the next pass once the one that failed is over', async () => {
        const ends = holdIngestion();
        const failing = runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        await vi.waitFor(() => expect(mocks.runEventBaseIngestion).toHaveBeenCalledTimes(1));
        ends[0].reject(new Error('the collection could not be resolved'));
        await expect(failing).rejects.toThrow('the collection could not be resolved');
        const next = runAutoSync(SETTINGS, 'MESSAGE_RECEIVED');
        await vi.waitFor(() => expect(mocks.runEventBaseIngestion).toHaveBeenCalledTimes(2));
        ends[1].resolve();
        await next;
    });
});
