/**
 * The pass going on and the pass record (src/features/eventbase/compaction.js): a reply sent during a pass waits for it,
 * with a Cancel button; Cancel stops the pass, SillyTavern's Stop ends the wait and leaves the pass; a chat change stops
 * the pass; the record is found nearest the end of the chat that belongs to the collection in use, and written on a message
 * still in the chat, the chat saved.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
    const listeners = new Map();
    return {
        listeners,
        chat: [],
        chatId: 'chat-1',
        saveChat: vi.fn(async () => {}),
        isRead: vi.fn(() => false),
    };
});

vi.mock('../src/sillytavern/chat.js', () => ({
    getContext: () => ({ saveChat: mocks.saveChat }),
    getCurrentChatId: () => mocks.chatId,
}));
vi.mock('../src/sillytavern/events.js', () => ({
    event_types: { CHAT_CHANGED: 'chat_id_changed', GENERATION_STOPPED: 'generation_stopped' },
    eventSource: {
        on: (name, handler) => { mocks.listeners.set(name, [...(mocks.listeners.get(name) ?? []), handler]); },
        removeListener: (name, handler) => { mocks.listeners.set(name, (mocks.listeners.get(name) ?? []).filter(known => known !== handler)); },
    },
}));
vi.mock('../src/sillytavern/log.js', () => ({ log: { warn() {}, error() {}, domain() {}, trace() {}, verbose() {}, lifecycle() {} } }));
vi.mock('../src/shared/chat-messages.js', () => ({ chatMessages: () => mocks.chat }));
vi.mock('../src/features/eventbase/eventbase-store.js', () => ({ messageReadCheckAsItStands: () => mocks.isRead }));
vi.mock('../src/features/eventbase/prompt-counts.js', () => ({ promptCountsOf: vi.fn() }));

import { PASS_RECORD_KEY, PASS_RECORD_VERSION } from '../src/features/eventbase/compaction-core.js';
import {
    findPassRecord, runTrackedPass, runningPassOf, waitForRunningPass, writePassRecord,
} from '../src/features/eventbase/compaction.js';

const emit = name => (mocks.listeners.get(name) ?? []).slice().forEach(handler => handler());
const recordOf = (registryKey, extra = {}) => ({ version: PASS_RECORD_VERSION, registryKey, summary: 's', summaryThrough: null, recap: 'r', committedAt: 'now', messagesCommitted: 2, ...extra });
const messageWith = record => ({ mes: 'text', is_user: false, extra: record ? { [PASS_RECORD_KEY]: record } : {} });

/** A pass whose work the test settles by hand. */
const startPass = (chatId = 'chat-1') => {
    let finish;
    const state = { signal: null, ended: false };
    const ending = runTrackedPass({ chatId, firstMessage: 4, lastMessage: 9 }, signal => new Promise((resolve) => {
        state.signal = signal;
        finish = resolve;
    })).then(() => { state.ended = true; });
    return { state, ending, finish: () => finish() };
};

let toast;
beforeEach(() => {
    mocks.listeners.clear();
    mocks.chat = [];
    mocks.chatId = 'chat-1';
    mocks.saveChat.mockClear();
    mocks.isRead.mockReset().mockReturnValue(false);
    let onCancel = null;
    toast = { clickCancel: () => onCancel?.(), find: vi.fn(() => ({ on: (_event, handler) => { onCancel = handler; } })) };
    globalThis.toastr = { info: vi.fn(() => toast), clear: vi.fn() };
});

describe('waitForRunningPass', () => {
    it('does not wait, and shows nothing, when no pass is going on', async () => {
        expect(await waitForRunningPass()).toBe('none');
        expect(globalThis.toastr.info).not.toHaveBeenCalled();
    });

    it('does not wait for a pass going on in another chat', async () => {
        const pass = startPass('chat-2');
        expect(await waitForRunningPass()).toBe('none');
        pass.finish();
        await pass.ending;
    });

    it('waits for the pass to finish, with a notice that names its messages, and takes the notice down', async () => {
        const pass = startPass();
        const waiting = waitForRunningPass();
        await Promise.resolve();
        expect(globalThis.toastr.info).toHaveBeenCalledTimes(1);
        expect(globalThis.toastr.info.mock.calls[0][0]).toContain('messages 4–9');
        expect(globalThis.toastr.info.mock.calls[0][0]).toContain('Cancel');
        let isWaitOver = false;
        waiting.then(() => { isWaitOver = true; });
        await Promise.resolve();
        expect(isWaitOver).toBe(false);

        pass.finish();
        expect(await waiting).toBe('finished');
        expect(globalThis.toastr.clear).toHaveBeenCalledWith(toast);
        expect(runningPassOf('chat-1')).toBeNull();
    });

    it('stops the pass on Cancel, waits until it has wound down, and answers cancelled', async () => {
        const pass = startPass();
        const waiting = waitForRunningPass();
        await Promise.resolve();
        toast.clickCancel();
        expect(pass.state.signal.aborted).toBe(true);
        expect(pass.state.ended).toBe(false);
        pass.finish();
        expect(await waiting).toBe('cancelled');
        expect(pass.state.ended).toBe(true);
    });

    it('ends the wait on SillyTavern\'s Stop and leaves the pass running', async () => {
        const pass = startPass();
        const waiting = waitForRunningPass();
        await Promise.resolve();
        emit('generation_stopped');
        expect(await waiting).toBe('stopped');
        expect(pass.state.signal.aborted).toBe(false);
        expect(runningPassOf('chat-1')).not.toBeNull();
        expect(mocks.listeners.get('generation_stopped')).toEqual([]);
        pass.finish();
        await pass.ending;
    });

    it('ends the wait when the pass fails, as it has nothing left to wait for', async () => {
        let fail;
        const ending = runTrackedPass({ chatId: 'chat-1', firstMessage: 0, lastMessage: 1 }, () => new Promise((_resolve, reject) => { fail = reject; }));
        const waiting = waitForRunningPass();
        await Promise.resolve();
        fail(new Error('boom'));
        expect(await waiting).toBe('finished');
        await expect(ending).rejects.toThrow('boom');
    });
});

describe('runTrackedPass', () => {
    it('stops the pass when the chat changes, and listens no more once it ended', async () => {
        const pass = startPass();
        await Promise.resolve();
        expect(runningPassOf('chat-1')).toMatchObject({ firstMessage: 4, lastMessage: 9 });
        emit('chat_id_changed');
        expect(pass.state.signal.aborted).toBe(true);
        pass.finish();
        await pass.ending;
        expect(mocks.listeners.get('chat_id_changed')).toEqual([]);
        expect(runningPassOf('chat-1')).toBeNull();
    });
});

describe('findPassRecord', () => {
    it('finds nothing without a collection, or a chat with no record', () => {
        mocks.chat = [messageWith(null), messageWith(null)];
        expect(findPassRecord(null)).toBeNull();
        expect(findPassRecord('k')).toBeNull();
    });

    it('finds the record nearest the end of the chat that was written to the collection in use', () => {
        mocks.chat = [messageWith(recordOf('k', { summary: 'old' })), messageWith(null), messageWith(recordOf('k', { summary: 'new' })), messageWith(null)];
        const found = findPassRecord('k');
        expect(found.chatIndex).toBe(2);
        expect(found.record.summary).toBe('new');
        expect(found.message).toBe(mocks.chat[2]);
    });

    it('lets an earlier record take over when the later one is of another collection that has not read its message', () => {
        mocks.chat = [messageWith(recordOf('k', { summary: 'mine' })), messageWith(recordOf('other', { summary: 'theirs' }))];
        expect(findPassRecord('k').record.summary).toBe('mine');
    });

    it('takes a record a branch copied, once the collection in use has read the message that holds it', () => {
        mocks.chat = [{ mes: 'hello', is_user: true, extra: { [PASS_RECORD_KEY]: recordOf('parent') } }];
        expect(findPassRecord('fork')).toBeNull();
        mocks.isRead.mockReturnValue(true);
        expect(findPassRecord('fork').chatIndex).toBe(0);
    });

    it('skips a record of another version', () => {
        mocks.chat = [messageWith(recordOf('k', { version: PASS_RECORD_VERSION + 1 }))];
        expect(findPassRecord('k')).toBeNull();
    });
});

describe('writePassRecord', () => {
    it('writes the record on the message, keeps its other extras, and saves the chat', async () => {
        const message = { mes: 'x', extra: { other: 1 } };
        mocks.chat = [message];
        expect(await writePassRecord(message, recordOf('k'))).toBe(true);
        expect(message.extra).toEqual({ other: 1, [PASS_RECORD_KEY]: recordOf('k') });
        expect(mocks.saveChat).toHaveBeenCalledTimes(1);
    });

    it('writes nothing when the message left the chat meanwhile', async () => {
        const message = { mes: 'x', extra: {} };
        mocks.chat = [];
        expect(await writePassRecord(message, recordOf('k'))).toBe(false);
        expect(message.extra).toEqual({});
        expect(mocks.saveChat).not.toHaveBeenCalled();
    });
});
