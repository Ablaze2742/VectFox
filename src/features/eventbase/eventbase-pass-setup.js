/**
 * Getting a chat ready for its first memory pass (plans/compaction.md, section 11). Nothing is set up when a chat opens, so
 * a short chat never gets a collection; the first pass that is due runs this. It keeps the steps the AutoSync page's switch
 * used to take, and drops its backlog question, as big passes run without asking:
 *   - several collections and none in use: ask which one to use (askWhichChatCollection);
 *   - no collection, on a branch or a checkpoint: offer to fork the parent's events (_offerEventBaseFork);
 *   - no collection: the first pass makes it, as Vectorize Content does for a new chat;
 *   - a collection in use: put it in use (useChatCollection) and stamp its start marker where it has none.
 * A chat the user turned a question down for is not asked again until it is opened again.
 */
import { log } from '../../sillytavern/log.js';
import { getChatUUID } from '../../shared/collection-ids.js';
import { askWhichChatCollection, collectionInUse, useChatCollection } from './eventbase-chat-collections.js';
import { findEventBaseForkSource, forkEventBaseFromSource } from './eventbase-fork.js';
import { getAutoSyncMarker, stampAutoSyncMarker } from './eventbase-store.js';

/** Chats whose question the user turned down, by chat UUID: not asked again until a chat is opened, or Resume. */
const chatsDeclined = new Set();

/**
 * Offer to fork a branch or checkpoint chat's EventBase from its parent.
 *
 * @param {object} settings
 * @returns {Promise<'forked'|'vectorize'|'cancel'>}
 *   'forked' — this chat now has its own collection; 'vectorize' — no parent to fork from, or the user chose to start
 *   over; 'cancel' — the user closed the popup, stopped the fork, or it failed.
 */
async function offerEventBaseFork(settings) {
    let found;
    try {
        found = await findEventBaseForkSource(settings);
    } catch (err) {
        log.error('[AutoSync][fork] looking for a parent EventBase failed:', err);
        toastr.error(err?.message || String(err), 'Could not check for a parent chat');
        return 'cancel';
    }
    // Collections holding this branch's history, none in use in its parent chat: never read (D18), and said in red.
    if (found.problem) {
        log.warn(`[AutoSync][fork] ${found.problem}`);
        toastr.error(found.problem, 'EventBase', { timeOut: 15000, extendedTimeOut: 10000 });
        return 'cancel';
    }
    const { source } = found;
    if (!source) return 'vectorize';

    const remainingCount = Math.max(0, source.chatMessageCount - source.sharedPrefixLength);
    const { choicePopup } = await import('../../sillytavern/popup.js');
    const choice = await choicePopup([
        { icon: 'fa-code-branch', text: 'This chat is a branch or checkpoint.' },
        { text: 'Messages it shares with its parent:', name: String(source.sharedPrefixLength) },
        { text: "The parent's EventBase:", name: source.collectionId },
        { text: "Fork from parent copies the events for those messages into this chat's own EventBase, with no LLM calls and no embedding." },
        ...(remainingCount > 0 ? [{ text: 'Messages after them, still to read:', name: String(remainingCount) }] : []),
        { text: "If the parent's EventBase is locked to this chat, it is unlocked, as its later events belong to the parent's story." },
        { text: "Vectorize from scratch reads this chat's whole history again." },
    ], { choices: [{ text: 'Fork from parent', value: 'fork' }, { text: 'Vectorize from scratch', value: 'vectorize' }] });

    if (choice === 'vectorize') return 'vectorize';
    if (choice !== 'fork') return 'cancel';

    try {
        const result = await forkEventBaseFromSource(settings, source);
        log.lifecycle(`[AutoSync][fork] copied ${result.eventCount} events from the parent chat`);
        return 'forked';
    } catch (err) {
        if (err?.name === 'AbortError') {
            log.lifecycle('[AutoSync][fork] stopped by the user');
            return 'cancel';
        }
        log.error('[AutoSync][fork] fork failed:', err);
        toastr.error(err?.message || String(err), 'EventBase fork failed');
        return 'cancel';
    }
}

/**
 * Get the open chat ready for a memory pass, asking what only the user can answer.
 *
 * @param {object} settings - VectFox settings
 * @returns {Promise<{isReady: boolean}>} isReady false when the user turned a question down, or the chat has no collection to
 *   use after a fork; the first pass of a chat with no collection makes it, and is ready
 */
export async function prepareChatForPass(settings) {
    const uuid = getChatUUID();
    if (!uuid || chatsDeclined.has(uuid)) return { isReady: false };
    const decline = (reason) => {
        chatsDeclined.add(uuid);
        log.lifecycle(`[AutoSync] The memory pass waits: ${reason}`);
        return { isReady: false };
    };

    let inUse = collectionInUse(settings);
    if (!inUse.collection && inUse.collections.length > 0) {
        // The chat has collections, none locked to it: ask which one memory passes write.
        if (!await askWhichChatCollection(settings)) return decline('no collection was chosen for this chat');
        inUse = collectionInUse(settings);
    } else if (!inUse.collection && inUse.collections.length === 0) {
        // A branch or checkpoint can take its parent's events instead of re-extracting the shared history.
        const forkChoice = await offerEventBaseFork(settings);
        if (forkChoice === 'cancel') return decline('the fork offer was turned down');
        if (forkChoice === 'forked') {
            inUse = collectionInUse(settings);
            if (!inUse.collection) {
                toastr.error('The forked EventBase is not recognized as this chat\'s collection. Check the console log.', 'VectFox');
                return decline('the forked collection was not found');
            }
        }
    }

    const { collection } = inUse;
    if (collection) {
        // In use in this chat, the chat's other collections unlocked there, with the start marker the passes' windows are
        // laid from: where its events end, or the chat's first message while it holds none.
        useChatCollection(collection.registryKey);
        if (typeof getAutoSyncMarker(collection.registryKey) !== 'number') {
            await stampAutoSyncMarker(collection.registryKey, settings, { emptyMarker: 0 });
        }
    }
    return { isReady: true };
}

/** Forget the chats whose question was turned down: a chat opened (src/index.js, CHAT_CHANGED), or the AutoSync page's Resume. */
export function forgetDeclinedChats() {
    chatsDeclined.clear();
}
