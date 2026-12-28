/**
 * The summary and recap block and Ghosting (src/features/eventbase/summarizer-injection.js; plans/compaction.md): the
 * recap a pass builds (buildSummarizerInjection), the block at the top of the chat history (setTopBlock), what the
 * Action page previews (storedTopBlockOf), and the master-switch gate on refreshWorldInfoEntryDepthCache (the ghosting
 * WI scan-depth cache lives in the same module).
 *
 * Locks in the part most prone to silent breakage: sort by source_window_end desc → slice top N → render
 * chronologically inside <VectFoxSummarizer> tags, each line labelled #N → strip [EVENT_TYPE] prefixes, plus the
 * early-exits: the collection is the chat's collection in use, from the one route (collectionInUse), and with none in
 * use, or the one in use paused, nothing is read (D18). A recap whose read settles past its run's bound builds nothing.
 * The top block sits at the depth of the messages left after Ghosting and is cleared when it has no text. The depth
 * refresh must not load lorebooks while VectFox is disabled, and must warn instead of failing silently. Ghosting takes
 * the messages up to the boundary the newest pass record sets that the collection in use has read, by their hashes, out
 * of SillyTavern's prompt copy, also after a message it read left the chat, finding each by the number SillyTavern
 * gives it, keeps a summary and a message it has not read where they are, never takes the latest message nor a message
 * World Info scans, and takes nothing out with no pass record, so the prompt's opening changes only when a pass commits.
 * It lists the windows the collection's events show only while VectFox is on, and goes by which messages were read when
 * the reply step took it, so a window read while a pass runs stays.
 *
 * summarizer-injection.js's imports are mocked (same pattern as backend-manager.test.js),
 * except feature-gate.js and constants.js, which stay real.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// vi.hoisted lifts these so the (also-hoisted) vi.mock factories can reference them.
const mocks = vi.hoisted(() => ({
    setExtensionPrompt: vi.fn(),
    listChunks: vi.fn(),
    getChatUUID: vi.fn(() => 'uuid-1'),
    collectionInUse: vi.fn(),
    findPassRecord: vi.fn(),
}));
const IN_USE = { collection: { collectionId: 'c', registryKey: 'k', isPaused: false }, reason: null, collections: [], lockedElsewhere: [] };

vi.mock('../../../../../script.js', () => ({ setExtensionPrompt: mocks.setExtensionPrompt, extension_prompt_types: { IN_CHAT: 1 } }));
// Host modules that summarizer-injection.js imports but the tests don't drive.
// They don't exist in the repo (ST provides them at runtime) and an unmocked
// host module throws on import (vitest.config.js), so stub them here.
vi.mock('../../../../extensions.js', () => ({ getContext: vi.fn(() => ({ chat: [] })) }));
vi.mock('../../../../world-info.js', () => ({ getWorldInfoSettings: vi.fn(() => ({})), getSortedEntries: vi.fn(async () => []) }));
vi.mock('../../../../utils.js', () => ({}));
vi.mock('../src/features/vector-backend/backend-registry.js', () => ({ getBackend: vi.fn(async () => ({ listChunks: mocks.listChunks })) }));
vi.mock('../src/shared/collection-ids.js', () => ({
    getChatUUID: mocks.getChatUUID,
    resolveBackendForCollection: (id) => ({ backend: null, collectionId: id }),
}));
// The pass record the Action page's preview reads.
vi.mock('../src/features/eventbase/compaction.js', () => ({ findPassRecord: mocks.findPassRecord }));
vi.mock('../src/features/eventbase/eventbase-store.js', () => ({
    messageReadCheckOf: vi.fn(), messageReadCheckAsItStands: vi.fn(), loadEventWindows: vi.fn(),
}));
vi.mock('../src/features/eventbase/eventbase-chat-collections.js', () => ({
    NOT_IN_USE_REASON: { NO_CHAT: 'no-chat', NO_COLLECTION: 'no-collection', NONE_IN_USE: 'none-in-use' },
    collectionInUse: mocks.collectionInUse,
    noCollectionInUseText: (inUse, consequence) => (inUse.reason === 'none-in-use' ? `No collection is in use in this chat, so ${consequence}.` : null),
}));
vi.mock('../src/sillytavern/log.js', () => ({ log: { warn() {}, error() {}, domain() {}, trace() {}, verbose() {}, lifecycle() {}, enabled: () => false } }));

// SillyTavern modules the feature barrels reach; nothing this test runs uses them. SECRET_KEYS is
// read when embedding/providers.js loads.
vi.mock('../../../../openai.js', () => ({ promptManager: null }));
vi.mock('../../../../tokenizers.js', () => ({ countTokensOpenAIAsync: vi.fn(), getTokenCountAsync: vi.fn() }));
vi.mock('../../../../secrets.js', () => ({ SECRET_KEYS: {} }));
vi.mock('../../../../textgen-settings.js', () => ({}));

import {
    applyGhosting, loadMessagesReadForGhosting, messagesReadForGhosting, buildSummarizerInjection, refreshWorldInfoEntryDepthCache,
    setTopBlock, storedTopBlockOf,
} from '../src/features/eventbase/summarizer-injection.js';
import { RunEndedError, runWithinTimeLimit, startTimedRun } from '../src/shared/timed-run.js';
import { resetRetrievalFailureNotifications } from '../src/shared/model-config-notifier.js';
import { getSortedEntries, getWorldInfoSettings } from '../../../../world-info.js';
import { getContext } from '../../../../extensions.js';
import { loadEventWindows, messageReadCheckAsItStands, messageReadCheckOf } from '../src/features/eventbase/eventbase-store.js';
import { hashSourceMessage, sourceMessageHashes } from '../src/features/eventbase/eventbase-message-hash.js';
import { openChatStoryOrder, setMessageSource } from '../src/shared/chat-messages.js';
import { log } from '../src/sillytavern/log.js';

const SETTINGS = (over = {}) => ({
    enabled: true,
    summarizer_injection_count: 30,
    summarizer_injection_full_detail: false, // summary-only for the format/sort tests
    position: 1,
    depth: 4,
    vector_backend: 'qdrant',
    ...over,
});
const ev = (swe, text, extra = {}) => ({ text, metadata: { eventbase: true, source_window_end: swe, ...extra } });
const lastInjected = () => mocks.setExtensionPrompt.mock.calls.at(-1);
/** Ghosting's read as the reply step runs it, in a run with no time limit. */
const loadGhostingReads = (settings, inUse) => loadMessagesReadForGhosting(settings, inUse, startTimedRun({ name: 'Ghosting read', timeLimitMs: null }));
// SillyTavern's prompt copy of a chat, as its interceptors get it: the chat less its hidden messages (a hidden one with
// tool calls stays while tool calling is on), each copy numbered by its place in that list.
const promptOf = (chat, isToolCallingOn = false) => chat
    .filter(message => !message.is_system || (isToolCallingOn && Array.isArray(message.extra?.tool_invocations)))
    .map((message, index) => ({ ...message, index }));
// EventBase read these messages: the store's read check knows each by its hash, as for a message in a window it read.
const readMessagesAre = (messages) => {
    const readHashes = new Set(messages.map(message => String(hashSourceMessage(message))));
    messageReadCheckOf.mockReturnValue(hash => readHashes.has(hash));
    messageReadCheckAsItStands.mockReturnValue(hash => readHashes.has(hash));
};
// EventBase read the open chat's first `count` messages in story order.
const readStoryFirst = count => readMessagesAre(openChatStoryOrder().messages.slice(0, count));

beforeEach(() => {
    mocks.setExtensionPrompt.mockClear();
    mocks.listChunks.mockReset();
    mocks.getChatUUID.mockReturnValue('uuid-1');
    mocks.collectionInUse.mockReset().mockReturnValue(IN_USE);
    mocks.findPassRecord.mockReset();
});

describe('buildSummarizerInjection (the recap a pass stores)', () => {
    const NOTE = 'The newest recorded events, oldest → newest. Each line starts with its position in the conversation: a smaller # happened earlier. Do not quote these numbers.';
    const BLOCK = body => `<VectFoxSummarizer>\n${NOTE}\n${body}\n</VectFoxSummarizer>`;

    it('says why it has nothing while there is no chat, none is in use, or the one in use is paused', async () => {
        mocks.collectionInUse.mockReturnValue({ collection: null, reason: 'no-chat', collections: [], lockedElsewhere: [] });
        expect(await buildSummarizerInjection(SETTINGS())).toMatchObject({ count: 0, text: '', reason: 'no-chat' });

        mocks.collectionInUse.mockReturnValue({ collection: null, reason: 'none-in-use', collections: [{ registryKey: 'k' }], lockedElsewhere: [] });
        expect(await buildSummarizerInjection(SETTINGS())).toMatchObject({
            count: 0, reason: 'none-in-use', problem: 'No collection is in use in this chat, so Summarizer Injection reads nothing.',
        });
        mocks.collectionInUse.mockReturnValue({ ...IN_USE, collection: { ...IN_USE.collection, isPaused: true } });
        expect(await buildSummarizerInjection(SETTINGS())).toMatchObject({ count: 0, reason: 'paused' });
        expect(mocks.listChunks).not.toHaveBeenCalled();
    });

    it('reports a reason on empty outcomes', async () => {
        mocks.collectionInUse.mockReturnValue({ collection: null, reason: 'no-collection', collections: [], lockedElsewhere: [] });
        expect(await buildSummarizerInjection(SETTINGS())).toMatchObject({ count: 0, text: '', reason: 'no-collection' });
        mocks.collectionInUse.mockReturnValue(IN_USE);
        mocks.listChunks.mockResolvedValue({ items: [] });
        expect(await buildSummarizerInjection(SETTINGS())).toMatchObject({ count: 0, text: '', reason: 'no-events' });
    });

    it('reads the collection the caller resolved, asking the route nothing, and never touches the prompt', async () => {
        mocks.listChunks.mockResolvedValue({ items: [ev(2, 'X')] });
        const out = await buildSummarizerInjection(SETTINGS(), { ...IN_USE, collection: { ...IN_USE.collection, collectionId: 'c2' } });
        expect(out.count).toBe(1);
        expect(mocks.collectionInUse).not.toHaveBeenCalled();
        expect(mocks.listChunks.mock.calls[0][0]).toBe('c2');
        expect(mocks.setExtensionPrompt).not.toHaveBeenCalled();
    });

    it('takes the top N by source_window_end desc, renders them chronologically, each labelled with its message number, prefixes stripped', async () => {
        mocks.listChunks.mockResolvedValue({ items: [ev(2, '[MOVE] A'), ev(8, '[TALK] D'), ev(4, '[MOVE] B'), ev(6, 'C')] });
        const out = await buildSummarizerInjection(SETTINGS({ summarizer_injection_count: 3 }));
        expect(out.count).toBe(3);
        // top-3 by swe desc = D(8), C(6), B(4), rendered oldest first, under a header saying how to read the numbers
        expect(out.text).toBe(BLOCK('- #4: B\n- #6: C\n- #8: D'));
    });

    it('labels an event with its first message, where it has one, as StoryArc does', async () => {
        mocks.listChunks.mockResolvedValue({ items: [ev(9, 'A', { source_window_start: 8 })] });
        expect((await buildSummarizerInjection(SETTINGS())).text).toBe(BLOCK('- #8: A'));
    });

    it('takes all when fewer events than N exist (no padding)', async () => {
        mocks.listChunks.mockResolvedValue({ items: [ev(2, 'X'), ev(4, 'Y')] });
        const out = await buildSummarizerInjection(SETTINGS({ summarizer_injection_count: 10 }));
        expect(out.count).toBe(2);
        expect(out.text).toBe(BLOCK('- #2: X\n- #4: Y'));
    });

    it('clamps count to 50', async () => {
        mocks.listChunks.mockResolvedValue({ items: Array.from({ length: 60 }, (_, i) => ev(i, 'e' + i)) });
        const out = await buildSummarizerInjection(SETTINGS({ summarizer_injection_count: 999 }));
        expect(out.count).toBe(50);
        // open tag + header + 50 lines + close tag
        expect(out.text.split('\n').length).toBe(53);
    });

    it('ignores non-eventbase items (e.g. metadata:{} from standard+no-plugin)', async () => {
        mocks.listChunks.mockResolvedValue({ items: [{ text: 'hash-only', metadata: {} }, ev(2, 'real')] });
        const out = await buildSummarizerInjection(SETTINGS());
        expect(out.count).toBe(1);
        expect(out.text).toBe(BLOCK('- #2: real'));
    });

    it('char budget keeps the most-recent events and drops the oldest overflow', async () => {
        // 6 events ~30 chars each; budget 80 → fits the latest 2-3, drops the rest.
        mocks.listChunks.mockResolvedValue({ items: [
            ev(10, 'AAAAAAAAAAAAAAAAAAAA'), ev(9, 'BBBBBBBBBBBBBBBBBBBB'),
            ev(8, 'CCCCCCCCCCCCCCCCCCCC'), ev(7, 'DDDDDDDDDDDDDDDDDDDD'),
            ev(6, 'EEEEEEEEEEEEEEEEEEEE'), ev(5, 'FFFFFFFFFFFFFFFFFFFF'),
        ] });
        const out = await buildSummarizerInjection(SETTINGS({ summarizer_injection_count: 6, summarizer_injection_max_chars: 80 }));
        expect(out.count).toBeLessThan(6);          // trimmed
        expect(out.count).toBeGreaterThanOrEqual(1);
        expect(out.text).toContain('- #10: AAAAAAAAAAAAAAAAAAAA'); // newest always kept
        expect(out.text).not.toContain('FFFFFFFFFFFFFFFFFFFF');    // oldest dropped
    });

    it('always includes the latest event even if it alone exceeds the budget', async () => {
        mocks.listChunks.mockResolvedValue({ items: [ev(10, 'X'.repeat(500)), ev(9, 'older')] });
        const out = await buildSummarizerInjection(SETTINGS({ summarizer_injection_count: 2, summarizer_injection_max_chars: 50 }));
        expect(out.count).toBe(1);
        expect(out.text).toContain('X'.repeat(500));
        expect(out.text).not.toContain('older');
    });

    it('max_chars = 0 disables the cap', async () => {
        mocks.listChunks.mockResolvedValue({ items: Array.from({ length: 40 }, (_, i) => ev(i, 'e'.repeat(100))) });
        const out = await buildSummarizerInjection(SETTINGS({ summarizer_injection_count: 40, summarizer_injection_max_chars: 0 }));
        expect(out.count).toBe(40);
    });

    it('fetches the whole collection (not a small sample) so the true most-recent N are found', async () => {
        // listChunks returns points in backend ID order, NOT source_window_end order.
        // A small limit returns a random sample → wrong "last N". Must overfetch.
        mocks.listChunks.mockResolvedValue({ items: [] });
        await buildSummarizerInjection(SETTINGS({ summarizer_injection_count: 30 }));
        const opts = mocks.listChunks.mock.calls[0][2];
        expect(opts.limit).toBeGreaterThanOrEqual(10000);
    });

    it('picks the globally-most-recent N even when listChunks returns them unordered', async () => {
        // Simulate the real bug: recent events arrive AFTER older ones in the list.
        mocks.listChunks.mockResolvedValue({ items: [
            ev(2107, 'old-ish'), ev(1621, 'oldest'),
            ev(2119, 'newest'), ev(2113, 'second'), ev(2111, 'third'),
        ] });
        const out = await buildSummarizerInjection(SETTINGS({ summarizer_injection_full_detail: false, summarizer_injection_count: 3 }));
        expect(out.count).toBe(3);
        // top-3 by swe = 2119, 2113, 2111; rendered chronological
        expect(out.text).toBe(BLOCK('- #2111: third\n- #2113: second\n- #2119: newest'));
    });

    it('full-detail mode lists structured fields (content-only) under each summary', async () => {
        mocks.listChunks.mockResolvedValue({ items: [
            ev(8, '[TALK] Pact sealed', {
                cause: 'tension rose', result: 'alliance formed',
                characters: ['Heron', 'Engni'], locations: ['Hollow Aqueduct'],
                items: ['tideglass', 'lantern'], DateTime: '2026-01-02T03:04:00.000Z',
                concepts: ['accord'], keywords: ['pact', 'accord'],
                open_threads: ['who funds it?'],
            }),
        ] });
        const out = await buildSummarizerInjection(SETTINGS({ summarizer_injection_full_detail: true, summarizer_injection_count: 1 }));
        expect(out.count).toBe(1);
        expect(out.text).toBe(BLOCK([
            '- #8: tension rose Pact sealed alliance formed',
            '  Cause: tension rose',
            '  Result: alliance formed',
            '  Characters: Heron, Engni',
            '  Locations: Hollow Aqueduct',
            '  Items: tideglass, lantern',
            '  When: 2026-01-02T03:04:00.000Z',
            '  Concepts: accord',
            '  Keywords: pact, accord',
            '  Open threads: who funds it?',
            '  Message index: 8',
        ].join('\n')));
    });

    it('full-detail mode omits empty fields (compact for sparse events)', async () => {
        mocks.listChunks.mockResolvedValue({ items: [
            ev(4, 'just a summary', { cause: '', result: '', items: [], concepts: [null, ''], keywords: ['k1'] }),
        ] });
        const out = await buildSummarizerInjection(SETTINGS({ summarizer_injection_full_detail: true }));
        expect(out.text).toBe(BLOCK(['- #4: just a summary', '  Keywords: k1', '  Message index: 4'].join('\n')));
    });
});

describe('setTopBlock', () => {
    const RECORD = { summary: 'Mara and Orrin reached the harbor.', recap: '<VectFoxSummarizer>\n- #4: Mara finds a key\n</VectFoxSummarizer>' };

    it('puts the summary in its template, a blank line and the recap in the Summarizer slot, in chat at the depth of the messages left', () => {
        expect(setTopBlock(SETTINGS(), RECORD, 12)).toEqual({ isSet: true });
        expect(mocks.setExtensionPrompt).toHaveBeenCalledWith(
            '3_vectfox_summarizer',
            `[Summary: Mara and Orrin reached the harbor.]\n\n${RECORD.recap}`,
            1, 12, false,
        );
    });

    it('puts the block deeper than the chat even with nothing left but the latest message, never at depth 0', () => {
        setTopBlock(SETTINGS(), RECORD, 0);
        expect(lastInjected()[3]).toBe(1);
    });

    it('fills the template the settings give, and the default one while the setting is empty', () => {
        setTopBlock(SETTINGS({ rolling_summary_template: 'Story so far: {{summary}}' }), RECORD, 5);
        expect(lastInjected()[1]).toBe(`Story so far: ${RECORD.summary}\n\n${RECORD.recap}`);
        setTopBlock(SETTINGS({ rolling_summary_template: '  ' }), RECORD, 5);
        expect(lastInjected()[1]).toBe(`[Summary: ${RECORD.summary}]\n\n${RECORD.recap}`);
    });

    it('puts the part there is when the other is empty', () => {
        setTopBlock(SETTINGS(), { summary: '', recap: RECORD.recap }, 5);
        expect(lastInjected()[1]).toBe(RECORD.recap);
        setTopBlock(SETTINGS(), { summary: RECORD.summary, recap: '' }, 5);
        expect(lastInjected()[1]).toBe(`[Summary: ${RECORD.summary}]`);
    });

    it('clears the slot with no pass record, or a record with neither part', () => {
        expect(setTopBlock(SETTINGS(), null, 5)).toEqual({ isSet: false });
        expect(lastInjected()).toEqual(['3_vectfox_summarizer', '', 1, 4, false]);
        expect(setTopBlock(SETTINGS(), { summary: ' ', recap: '' }, 5)).toEqual({ isSet: false });
        expect(lastInjected()[1]).toBe('');
    });
});

describe('storedTopBlockOf (the Action page\'s preview)', () => {
    const RECORD = { summary: 'They reached the harbor.', recap: 'RECAP', committedAt: '2026-12-01T10:00:00.000Z', messagesCommitted: 24 };

    it('gives the block of the newest valid pass record, and the pass that built it', () => {
        mocks.findPassRecord.mockReturnValue({ record: RECORD, chatIndex: 12 });
        expect(storedTopBlockOf(SETTINGS())).toEqual({
            text: '[Summary: They reached the harbor.]\n\nRECAP', chatIndex: 12, committedAt: RECORD.committedAt, messagesCommitted: 24, reason: undefined,
        });
        expect(mocks.findPassRecord).toHaveBeenCalledWith('k');
        expect(mocks.setExtensionPrompt).not.toHaveBeenCalled();
    });

    it('says no pass has run in a chat with none', () => {
        mocks.findPassRecord.mockReturnValue(null);
        expect(storedTopBlockOf(SETTINGS())).toEqual({ text: '', reason: 'no-record' });
    });

    it('says why it has nothing with no chat, none in use or the one in use paused, reading no record', () => {
        mocks.collectionInUse.mockReturnValue({ collection: null, reason: 'no-chat', collections: [], lockedElsewhere: [] });
        expect(storedTopBlockOf(SETTINGS())).toEqual({ text: '', reason: 'no-chat' });
        mocks.collectionInUse.mockReturnValue({ collection: null, reason: 'none-in-use', collections: [{ registryKey: 'k' }], lockedElsewhere: [] });
        expect(storedTopBlockOf(SETTINGS())).toMatchObject({ text: '', reason: 'none-in-use', problem: 'No collection is in use in this chat, so the summary and recap read nothing.' });
        mocks.collectionInUse.mockReturnValue({ ...IN_USE, collection: { ...IN_USE.collection, isPaused: true } });
        expect(storedTopBlockOf(SETTINGS())).toEqual({ text: '', reason: 'paused' });
        expect(mocks.findPassRecord).not.toHaveBeenCalled();
    });
});

describe('refreshWorldInfoEntryDepthCache', () => {
    beforeEach(() => {
        getSortedEntries.mockClear();
    });

    it('loads no lorebooks while the master switch is off', async () => {
        await refreshWorldInfoEntryDepthCache({ enabled: false });
        expect(getSortedEntries).not.toHaveBeenCalled();
    });

    it('loads the active lorebooks while VectFox is on', async () => {
        await refreshWorldInfoEntryDepthCache({ enabled: true });
        expect(getSortedEntries).toHaveBeenCalledTimes(1);
    });

    it('warns instead of failing silently when loading lorebooks throws', async () => {
        const warn = vi.spyOn(log, 'warn');
        const failure = new Error('lore load failed');
        getSortedEntries.mockRejectedValueOnce(failure);

        await refreshWorldInfoEntryDepthCache({ enabled: true });

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('scan-depth refresh failed'), failure);
        warn.mockRestore();
    });
});

describe('applyGhosting and the collection in use', () => {
    const GHOSTING = { enabled: true };
    const chatOf = () => ['a', 'b', 'c', 'd', 'e', 'f'].map(mes => ({ mes, is_user: false }));
    /** The newest pass record, on the message at this place in the chat: the boundary. */
    const boundaryAt = chatIndex => ({ chatIndex });

    beforeEach(() => {
        globalThis.window = {};
        messageReadCheckOf.mockReset();
        messageReadCheckAsItStands.mockReset();
        getWorldInfoSettings.mockReturnValue({});
    });

    it('takes the messages up to the boundary that the collection in use has read out of the prompt, and changes no chat message', () => {
        const chat = chatOf();
        getContext.mockReturnValue({ chat });
        readMessagesAre(chat.slice(0, 4));
        const prompt = promptOf(chat);
        expect(applyGhosting(prompt, GHOSTING, IN_USE, null, boundaryAt(3))).toEqual({ takenOutCount: 4, charsRemoved: 4 });
        expect(prompt.map(message => message.mes)).toEqual(['e', 'f']);
        expect(chat.map(message => message.mes)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
        expect(messageReadCheckOf).toHaveBeenCalledWith('k');
    });

    it('takes nothing out with no pass record, however much was read', () => {
        const chat = chatOf();
        getContext.mockReturnValue({ chat });
        readMessagesAre(chat);
        const prompt = promptOf(chat);
        expect(applyGhosting(prompt, GHOSTING, IN_USE, null, null)).toEqual({ takenOutCount: 0, charsRemoved: 0 });
        expect(prompt).toHaveLength(6);
        expect(globalThis.window.VectFox_LastGhost).toMatchObject({ takenOutCount: 0 });
    });

    it('takes nothing out while VectFox is off', () => {
        const chat = chatOf();
        getContext.mockReturnValue({ chat });
        readMessagesAre(chat);
        const prompt = promptOf(chat);
        expect(applyGhosting(prompt, { enabled: false }, IN_USE, null, boundaryAt(5))).toEqual({ takenOutCount: 0, charsRemoved: 0 });
        expect(prompt).toHaveLength(6);
    });

    it('stops at the boundary: messages read after it, by a pass still running or a manual run, stay until a commit moves it', () => {
        const chat = chatOf();
        getContext.mockReturnValue({ chat });
        readMessagesAre(chat);
        const prompt = promptOf(chat);
        expect(applyGhosting(prompt, GHOSTING, IN_USE, null, boundaryAt(2))).toEqual({ takenOutCount: 3, charsRemoved: 3 });
        expect(prompt.map(message => message.mes)).toEqual(['d', 'e', 'f']);
    });

    it('keeps no message verbatim, but never takes out the latest one', () => {
        const chat = chatOf();
        getContext.mockReturnValue({ chat });
        readMessagesAre(chat);
        const prompt = promptOf(chat);
        expect(applyGhosting(prompt, GHOSTING, IN_USE, null, boundaryAt(5))).toEqual({ takenOutCount: 5, charsRemoved: 5 });
        expect(prompt.map(message => message.mes)).toEqual(['f']);
    });

    it('keeps the messages World Info scans, so its keywords still fire', () => {
        const chat = chatOf();
        getContext.mockReturnValue({ chat });
        readMessagesAre(chat);
        getWorldInfoSettings.mockReturnValue({ world_info_depth: 3 });
        const prompt = promptOf(chat);
        expect(applyGhosting(prompt, GHOSTING, IN_USE, null, boundaryAt(5)).takenOutCount).toBe(3);
        expect(prompt.map(message => message.mes)).toEqual(['d', 'e', 'f']);
    });

    it('takes nothing out while World Info could scan the whole chat', () => {
        const chat = chatOf();
        getContext.mockReturnValue({ chat });
        readMessagesAre(chat);
        getWorldInfoSettings.mockReturnValue({ world_info_min_activations: 1, world_info_min_activations_depth_max: 0 });
        expect(applyGhosting(promptOf(chat), GHOSTING, IN_USE, null, boundaryAt(5)).takenOutCount).toBe(0);
    });

    it('takes nothing out while the collection in use is paused, or none is in use, asking what was read of none', () => {
        const paused = { ...IN_USE, collection: { ...IN_USE.collection, isPaused: true } };
        expect(applyGhosting(promptOf(chatOf()), GHOSTING, paused, null, boundaryAt(5))).toEqual({ takenOutCount: 0, charsRemoved: 0 });
        const none = { collection: null, reason: 'none-in-use', collections: [{ registryKey: 'k' }], lockedElsewhere: [] };
        expect(applyGhosting(promptOf(chatOf()), GHOSTING, none, null, boundaryAt(5))).toEqual({ takenOutCount: 0, charsRemoved: 0 });
        expect(messageReadCheckOf).not.toHaveBeenCalled();
    });

    it('takes out the messages EventBase read after Regenerate took the reply it read last out of the chat', () => {
        // EventBase read a to f and the reply g, which Regenerate then took out: the chat is shorter than what EventBase
        // read, and every message still in it was read.
        const chat = chatOf();
        readMessagesAre([...chat, { mes: 'g', is_user: false }]);
        getContext.mockReturnValue({ chat });
        const prompt = promptOf(chat);
        expect(applyGhosting(prompt, GHOSTING, IN_USE, null, boundaryAt(5))).toEqual({ takenOutCount: 5, charsRemoved: 5 });
        expect(prompt.map(message => message.mes)).toEqual(['f']);
    });

    it('keeps a message EventBase has not read where it is, as one edited after it was read, and takes out the read ones around it', () => {
        // EventBase read a to f, then c was edited: c now reads as a message it never read.
        const chat = chatOf();
        readMessagesAre(chatOf());
        chat[2].mes = 'c, edited';
        getContext.mockReturnValue({ chat });
        const prompt = promptOf(chat);
        expect(applyGhosting(prompt, GHOSTING, IN_USE, null, boundaryAt(5))).toEqual({ takenOutCount: 4, charsRemoved: 4 });
        expect(prompt.map(message => message.mes)).toEqual(['c, edited', 'f']);
    });

    it('takes out a message whose picture was re-rolled after it was read, and one read under the hash of its whole text', () => {
        const pictureOf = file => `<maintext>Mira lit the lamp.</maintext>\n<span class="auto-img-wrap"><img src="/user/images/${file}"></span>`;
        const chat = [...chatOf().slice(0, 4), { mes: 'e', is_user: false }, { mes: 'f', is_user: false }];
        chat[0].mes = 'Go\n\n  now';
        chat[1].mes = pictureOf('lamp_2026-10-08.png');
        chat[2].mes = 'Wait  here';
        chat[3].mes = pictureOf('lamp_2026-10-09.png');
        // b was read as it is now; d was read before its picture was re-rolled, a and c under the hash of their whole
        // text, as earlier versions of VectFox recorded them.
        const readHashes = new Set([
            String(hashSourceMessage(chat[1])), String(hashSourceMessage({ ...chat[3], mes: pictureOf('lamp_2026-10-01.png') })),
            ...[chat[0], chat[2]].map(message => sourceMessageHashes(message).at(-1)),
        ]);
        messageReadCheckOf.mockReturnValue(hash => readHashes.has(hash));
        getContext.mockReturnValue({ chat });
        const prompt = promptOf(chat);
        expect(applyGhosting(prompt, GHOSTING, IN_USE, null, boundaryAt(5)).takenOutCount).toBe(4);
        expect(prompt.map(message => message.mes)).toEqual(['e', 'f']);
    });

    it('goes by which messages were read when the reply step took it, so a window read while a pass runs stays', () => {
        const chat = chatOf();
        getContext.mockReturnValue({ chat });
        readMessagesAre(chat.slice(0, 2));
        const readBeforeThePass = messagesReadForGhosting(GHOSTING, IN_USE);
        expect(messageReadCheckAsItStands).toHaveBeenCalledWith('k');
        // A pass reads c and d meanwhile, and the record on the newest message says it committed them.
        readMessagesAre(chat.slice(0, 4));
        const prompt = promptOf(chat);
        expect(applyGhosting(prompt, GHOSTING, IN_USE, readBeforeThePass, boundaryAt(3))).toEqual({ takenOutCount: 2, charsRemoved: 2 });
        expect(prompt.map(message => message.mes)).toEqual(['c', 'd', 'e', 'f']);
    });

    it('takes which messages were read of no collection while VectFox is off, the collection in use is paused, or none is in use', () => {
        expect(messagesReadForGhosting({ enabled: false }, IN_USE)).toBeNull();
        expect(messagesReadForGhosting(GHOSTING, { ...IN_USE, collection: { ...IN_USE.collection, isPaused: true } })).toBeNull();
        expect(messagesReadForGhosting(GHOSTING, { collection: null, reason: 'none-in-use', collections: [], lockedElsewhere: [] })).toBeNull();
        expect(messageReadCheckAsItStands).not.toHaveBeenCalled();
    });

    it('publishes how many messages it took out, for the AutoSync page\'s readout', () => {
        const chat = chatOf();
        getContext.mockReturnValue({ chat });
        readMessagesAre(chat);
        applyGhosting(promptOf(chat), GHOSTING, IN_USE, null, boundaryAt(5));
        expect(globalThis.window.VectFox_LastGhost).toMatchObject({ takenOutCount: 5, charsRemoved: 5, approxTokens: 1 });
    });
});

describe('loadMessagesReadForGhosting', () => {
    const GHOSTING = { enabled: true };

    beforeEach(() => {
        loadEventWindows.mockReset().mockResolvedValue({ isRead: true });
    });

    it('lists the windows the events of the collection in use show, while VectFox is on', async () => {
        await loadGhostingReads(GHOSTING, IN_USE);
        expect(loadEventWindows).toHaveBeenCalledWith('k', GHOSTING);
    });

    it('lists nothing while VectFox is off, or the collection in use is paused, or none is in use', async () => {
        await loadGhostingReads({ enabled: false }, IN_USE);
        await loadGhostingReads(GHOSTING, { ...IN_USE, collection: { ...IN_USE.collection, isPaused: true } });
        await loadGhostingReads(GHOSTING, { collection: null, reason: 'none-in-use', collections: [], lockedElsewhere: [] });
        expect(loadEventWindows).not.toHaveBeenCalled();
    });

    // Every reader of the windows shares the one listing, so the run's end stops the wait, never the listing.
    it('waits for the shared listing as a step of its run, which hands the listing no signal', async () => {
        let settleListing;
        loadEventWindows.mockReturnValue(new Promise(resolve => { settleListing = resolve; }));
        const run = startTimedRun({ name: 'Ghosting read', timeLimitMs: null });
        const read = loadMessagesReadForGhosting(GHOSTING, IN_USE, run);

        await vi.waitFor(() => expect(run.runningSteps()).toHaveLength(1));
        expect(run.runningSteps()[0]).toMatchObject({ kind: 'database-listing', label: 'listing the chat\'s events', detail: 'Standard' });
        expect(loadEventWindows).toHaveBeenCalledWith('k', GHOSTING);
        run.end();
        settleListing({ isRead: true });

        await expect(read).rejects.toBeInstanceOf(RunEndedError);
        expect(run.finishedSteps().map(step => step.outcome)).toEqual(['cancelled']);
    });

    it('says in the console that the turn goes by the window record alone when the listing fails', async () => {
        loadEventWindows.mockResolvedValue({ isRead: false, problem: 'the database did not answer' });
        const domain = vi.spyOn(log, 'domain');
        await loadGhostingReads(GHOSTING, IN_USE);
        expect(domain).toHaveBeenCalledWith('injection', 'lifecycle', expect.stringContaining('goes by the window record alone'));
        domain.mockRestore();
    });
});

// A summarizer that registered a message source (H4 of InternalProject/Vectfox/plans/executed/vectfox-public-api.md, D6):
// EventBase reads the story, each summary as the messages it stands for, and ghosting keeps every summary where it is
// while it takes the read messages around it out of the prompt.
describe('applyGhosting beside a summarizer that registered a message source', () => {
    const GHOSTING = { enabled: true };
    const say = mes => ({ mes, is_user: false });
    const summaryOf = (mes, originals) => ({ mes, is_user: false, stands: originals });
    // Ghosts a prompt copy of the chat, SillyTavern's unless one is given, EventBase having read the story's first
    // `readCount` messages, and returns what was taken out and the prompt's texts.
    const ghost = (chat, readCount, { isToolCallingOn = false, prompt = promptOf(chat, isToolCallingOn) } = {}) => {
        getContext.mockReturnValue({ chat, isToolCallingSupported: () => isToolCallingOn });
        readStoryFirst(readCount);
        // The newest pass record sits on the chat's last message, so everything read is committed.
        return { result: applyGhosting(prompt, GHOSTING, IN_USE, null, { chatIndex: chat.length - 1 }), texts: prompt.map(message => message.mes) };
    };

    beforeEach(() => {
        globalThis.window = {};
        getWorldInfoSettings.mockReturnValue({});
        setMessageSource(message => (message.stands ? { owner: 'Lantern Summaries', originals: message.stands } : null));
    });

    afterEach(() => {
        setMessageSource(null);
    });

    it('maps the messages read, in story order, back to the chat, and takes out the read messages around a summary, never it', () => {
        // The story: a, b, then c, d and e behind the summary, then f and g. All 7 are read; g, the last, is kept.
        const chat = [say('a'), say('b'), summaryOf('S', [say('c'), say('d'), say('e')]), say('f'), say('g')];
        expect(ghost(chat, 7)).toEqual({ result: { takenOutCount: 3, charsRemoved: 3 }, texts: ['S', 'g'] });
    });

    it('keeps a summary that opens the chat, and takes out the read messages after it', () => {
        const chat = [summaryOf('S', [say('a'), say('b'), say('c')]), say('d'), say('e'), say('f')];
        expect(ghost(chat, 6)).toEqual({ result: { takenOutCount: 2, charsRemoved: 2 }, texts: ['S', 'f'] });
    });

    it('keeps a summary answered with none, of messages still in the chat, too', () => {
        const chat = [say('a'), summaryOf('S', []), say('b'), say('c')];
        expect(ghost(chat, 3)).toEqual({ result: { takenOutCount: 2, charsRemoved: 2 }, texts: ['S', 'c'] });
    });

    it('takes out the messages read when the summary lies past them, counting in story order', () => {
        // The story: a to d, then e and f behind the summary, then g. The first 3 are read.
        const chat = [say('a'), say('b'), say('c'), say('d'), summaryOf('S', [say('e'), say('f')]), say('g')];
        expect(ghost(chat, 3).texts).toEqual(['d', 'S', 'g']);
    });

    it('stops at a summary whose originals are not all read', () => {
        // The story: a, then b, c and d behind the summary, then e and f. EventBase read a, b and c: not d, the summary's last.
        const chat = [say('a'), summaryOf('S', [say('b'), say('c'), say('d')]), say('e'), say('f')];
        expect(ghost(chat, 3).texts).toEqual(['S', 'e', 'f']);
    });

    it('leaves a message with no text after the last message read as it is', () => {
        const chat = [say('a'), say('b'), say(''), say('c'), say('d')];
        expect(ghost(chat, 2)).toEqual({ result: { takenOutCount: 2, charsRemoved: 2 }, texts: ['', 'c', 'd'] });
        // Below a message read, it goes with the rest, and saves nothing.
        expect(ghost(chat, 3)).toEqual({ result: { takenOutCount: 3, charsRemoved: 3 }, texts: ['d'] });
    });

    it('finds each message by its number after an interceptor that ran first took some out', () => {
        // Vector Storage, whose interceptor runs before VectFox's, took b and f out of the prompt.
        const chat = [say('a'), say('b'), summaryOf('S', [say('c'), say('d')]), say('e'), say('f'), say('g')];
        const prompt = promptOf(chat).filter(message => !['b', 'f'].includes(message.mes));
        expect(ghost(chat, 7, { prompt })).toEqual({ result: { takenOutCount: 2, charsRemoved: 2 }, texts: ['S', 'g'] });
    });

    it('finds each message by its number past hidden messages, one with tool calls in the prompt while tool calling is on', () => {
        // A hidden message is read into the story, but SillyTavern leaves it out of the prompt, unless it holds tool
        // calls and tool calling is on.
        const hidden = { mes: 'h', is_user: false, is_system: true };
        const toolCall = { mes: '', is_user: false, is_system: true, extra: { tool_invocations: [{ name: 'roll' }] } };
        const chat = [say('a'), hidden, toolCall, summaryOf('S', [say('b')]), say('c'), say('d')];
        expect(ghost(chat, 5, { isToolCallingOn: true })).toEqual({ result: { takenOutCount: 2, charsRemoved: 2 }, texts: ['S', 'd'] });
        expect(ghost(chat, 5)).toEqual({ result: { takenOutCount: 2, charsRemoved: 2 }, texts: ['S', 'd'] });
    });

    it('keeps a message another extension added, and one whose number points to a message it does not copy', () => {
        const chat = ['a', 'b', 'c', 'd', 'e'].map((mes, day) => ({ mes, is_user: false, name: 'Rin', send_date: `day ${day}` }));
        const prompt = promptOf(chat);
        // Another extension adds a note of its own, with no number, and messages of its own that carry the numbers of b,
        // c and d, each differing from the message its number points to in its date, name or sender.
        prompt.splice(1, 0,
            { mes: 'note', is_user: false },
            { ...prompt[1], mes: 'date', send_date: 'day 9' },
            { ...prompt[2], mes: 'name', name: 'Aoi' },
            { ...prompt[3], mes: 'sender', is_user: true });
        expect(ghost(chat, 5, { prompt })).toEqual({
            result: { takenOutCount: 4, charsRemoved: 4 },
            texts: ['note', 'date', 'name', 'sender', 'e'],
        });
    });
});

describe('Ghosting between passes', () => {
    const messagesOf = count => Array.from({ length: count }, (_, i) => ({ mes: `m${i}`, is_user: i % 2 === 0 }));
    // Ghosts SillyTavern's prompt copy of a chat of `count` messages, every message read, the newest pass record on
    // the message at `boundary`, and returns the prompt's texts.
    const ghost = (count, boundary) => {
        const chat = messagesOf(count);
        getContext.mockReturnValue({ chat });
        readMessagesAre(chat);
        const prompt = promptOf(chat);
        applyGhosting(prompt, { enabled: true }, IN_USE, null, { chatIndex: boundary });
        return prompt.map(message => message.mes);
    };

    beforeEach(() => {
        globalThis.window = {};
        getWorldInfoSettings.mockReturnValue({});
        messageReadCheckOf.mockReset();
    });

    it('keeps the start of the prompt the same, turn after turn, until a commit moves the boundary', () => {
        // 25 turns from a chat of 12 messages, each adding a message and its reply, all read, the boundary at 9: the
        // prompt always opens at message 10.
        for (let turn = 0; turn < 25; turn++) {
            const count = 12 + 2 * (turn + 1);
            expect(ghost(count, 9)[0], `turn ${turn}`).toBe('m10');
        }
        // A commit moves it, and the prompt opens later.
        expect(ghost(62, 41)[0]).toBe('m42');
    });

    it('never takes out a message past what EventBase has read, whatever the boundary says', () => {
        const chat = messagesOf(40);
        getContext.mockReturnValue({ chat });
        readMessagesAre(chat.slice(0, 27));
        const prompt = promptOf(chat);
        applyGhosting(prompt, { enabled: true }, IN_USE, null, { chatIndex: 35 });
        expect(prompt.map(message => message.mes)).toEqual(messagesOf(40).slice(27).map(message => message.mes));
    });
});

// The reply step does not run the recap: a pass builds it when it commits, in a timed run when one is given. Its listing
// is a step of it, and one that settles after the run ended builds nothing, as the pass went on without it (GitHub issue #28).
describe('buildSummarizerInjection in a timed run', () => {
    const RUN = { name: 'Recap read', contextLabel: 'Recap', sourceName: 'recent event summaries', timeLimitMs: 15000 };

    beforeEach(() => {
        vi.useFakeTimers();
        globalThis.toastr = { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() };
        resetRetrievalFailureNotifications();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('cancels its listing at the time limit, says which step was running, and builds nothing when the listing answers later', async () => {
        let settleRead;
        let listingSignal;
        mocks.listChunks.mockImplementation((_collectionId, _settings, { signal }) => {
            listingSignal = signal;
            return new Promise(resolve => { settleRead = resolve; });
        });
        let building;
        const bound = runWithinTimeLimit(run => (building = buildSummarizerInjection(SETTINGS(), IN_USE, run)), RUN);

        await vi.advanceTimersByTimeAsync(15000);
        await bound;
        expect(listingSignal.aborted).toBe(true);
        settleRead({ items: [ev(2, 'The duel at the mill')] });

        await expect(building).rejects.toBeInstanceOf(RunEndedError);
        expect(mocks.setExtensionPrompt).not.toHaveBeenCalled();
        expect(globalThis.toastr.error).toHaveBeenCalledTimes(1);
        expect(globalThis.toastr.error.mock.calls[0][0]).toContain('Recap read stopped at its 15.0 s limit while listing the chat\'s events on Qdrant was still running.');
    });

    it('builds what it read inside its time limit', async () => {
        mocks.listChunks.mockResolvedValue({ items: [ev(2, 'The duel at the mill')] });
        let building;
        await runWithinTimeLimit(run => (building = buildSummarizerInjection(SETTINGS(), IN_USE, run)), RUN);

        const out = await building;
        expect(out.count).toBe(1);
        expect(out.text).toContain('The duel at the mill');
        expect(globalThis.toastr.error).not.toHaveBeenCalled();
    });

    it('says which step failed when the listing fails, and answers that it failed', async () => {
        mocks.listChunks.mockRejectedValue(new Error('Qdrant answered 500'));
        let building;
        await runWithinTimeLimit(run => (building = buildSummarizerInjection(SETTINGS(), IN_USE, run)), RUN);

        expect(await building).toMatchObject({ count: 0, text: '', reason: 'listchunks-error', error: 'Qdrant answered 500' });
        expect(globalThis.toastr.error).toHaveBeenCalledTimes(1);
        expect(globalThis.toastr.error.mock.calls[0][0]).toContain('Recap read stopped, as listing the chat\'s events on Qdrant failed: Qdrant answered 500.');
    });
});
