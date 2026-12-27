/**
 * ============================================================================
 * AUTOSYNC PAGE, STATIC MARKUP
 * ============================================================================
 * The settings panel's AutoSync page on GUI-DNA: the memory passes VectFox runs for the open chat when a reply's
 * prompt gets full (when one starts and how much stays unread after it), the recap each pass builds, and the
 * Ghosting readout. All three are always on while VectFox is on, so the page holds no switch for them. Every control
 * keeps the id settings-panel.js wires it by, and a row the wiring shows and hides keeps its id too. Collection in use
 * here, over the open chat's own collections (§1.2 of vectfox-multi-collection-per-chat.md), and the status under it
 * are built here as well. Pure: builds strings.
 * ============================================================================
 */

import { detail, field, fieldLabel, hint, input, notice, resultList, stack } from '../../shared/gui-dna/gui-dna-core.js';
import { buttonWithId, cardHeader, sliderNumber, switchRow } from '../../shared/gui-dna/panel-page-genes.js';
import { inUseSwitcherMarkup } from './in-use-switcher-markup.js';

const HIDDEN = ' style="display:none;"';

/** Collection in use here's dropdown, by its id. */
export const AUTOSYNC_IN_USE_ID = 'VectFox_autosync_in_use';

function passesCard() {
    return `<section class="vfx-card">
        ${cardHeader({ icon: 'fa-arrows-rotate', title: 'Memory passes', description: 'A full reply prompt makes VectFox read the oldest messages and take them out.' })}
        <div class="vfx-card-body vfx-grid">
            <div id="VectFox_autosync_collection" class="vfx-span"></div>
            <div id="VectFox_autosync_status" class="vfx-span" aria-live="polite"></div>
            <div id="VectFox_autosync_paused" class="vfx-span"${HIDDEN}>
                ${notice({ status: 'warning', text: 'Passes are paused for this chat: the provider rejected the EventBase model.' })}
                ${buttonWithId({ id: 'VectFox_autosync_resume', text: 'Resume', icon: 'fa-play' })}
            </div>
            ${field([
                fieldLabel({ text: 'Start a pass at', forId: 'VectFox_compaction_threshold_percent', hasHelp: true }),
                sliderNumber({ id: 'VectFox_compaction_threshold_percent', min: 20, max: 100, step: 5, title: 'Percent' }),
                hint({ text: 'How full the reply\'s prompt is, as a share of the room SillyTavern leaves for it.' }),
                detail({ text: 'The room is Context Size less Response length. After a reply whose prompt was this full, VectFox reads the oldest unread messages and takes them out of the prompt. The latest exchange is never read.' }),
            ])}
            ${field([
                fieldLabel({ text: 'Unread messages kept after a pass', forId: 'VectFox_compaction_watermark_percent', hasHelp: true }),
                sliderNumber({ id: 'VectFox_compaction_watermark_percent', min: 5, max: 90, step: 5, title: 'Percent' }),
                hint({ text: 'A pass reads until the rest fits in this share. At least 10 points under the start.' }),
                detail({ text: 'A low share reads more per pass and passes come less often. A prompt cache works best with fewer, bigger passes, as each pass changes the start of the prompt.' }),
            ])}
            ${stack([
                switchRow({ id: 'VectFox_autosync_popup', title: 'Toast on extraction', description: 'Shows a toast each time a pass starts reading a new window.' }),
                switchRow({ id: 'VectFox_autosync_show_progress_modal', title: 'Progress window', description: 'Shows progress while a pass runs. Vectorize Content always shows it.' }),
            ])}
        </div>
    </section>`;
}

function recapCard() {
    return `<section id="VectFox_summarizer_injection_group" class="vfx-card">
        ${cardHeader({ icon: 'fa-clock-rotate-left', title: 'Recap', description: 'Each pass builds a recap of the newest events, under the summary.' })}
        <div class="vfx-card-body vfx-grid">
            ${field([
                fieldLabel({ text: 'Events in the recap', forId: 'VectFox_summarizer_injection_count' }),
                sliderNumber({ id: 'VectFox_summarizer_injection_count', min: 1, max: 50, step: 1, title: 'Events' }),
                hint({ text: 'The newest events, in story order, each marked with the message it came from (#N).' }),
            ])}
            ${field([
                fieldLabel({ text: 'Max size (chars)', forId: 'VectFox_summarizer_injection_max_chars', hasHelp: true }),
                input({ id: 'VectFox_summarizer_injection_max_chars', type: 'number', min: 0, max: 100000, step: 500 }),
                hint({ text: '0 means no cap. Over it, the oldest events are left out.' }),
                detail({ text: 'A cap keeps a long recap from overflowing the model\'s context. The newest event always goes in, even when it alone is over the cap.' }),
            ], { isAdvanced: true })}
            ${switchRow({ id: 'VectFox_summarizer_injection_full_detail', title: 'Full event detail', description: 'Adds each event\'s cause, result, cast, places and other fields under it.', isSpan: true })}
        </div>
    </section>`;
}

function ghostingCard() {
    return `<section id="VectFox_eventbase_ghost_group" class="vfx-card">
        ${cardHeader({ icon: 'fa-ghost', title: 'Ghosting', description: 'Messages a pass read leave the prompt; the summary and recap stand in.' })}
        <div class="vfx-card-body vfx-grid">
            <div id="VectFox_eventbase_ghost_readout">${notice({ status: 'info', text: 'Last turn: no reply yet.' })}</div>
        </div>
    </section>`;
}

/**
 * The AutoSync page's cards: Memory passes, Recap and Ghosting.
 *
 * @returns {string}
 */
export function autoSyncPageMarkup() {
    return passesCard() + recapCard() + ghostingCard();
}

/**
 * The counts behind a status: the chat's messages, how far vectorization reaches, how full the last reply's prompt was
 * against where a pass starts, and what the last pass committed.
 */
function countsLine({ chatMessageCount, vectorizedCount, isLatestTurnSettling, lastFullness, thresholdPercent, lastPassMessageCount }) {
    if (typeof chatMessageCount !== 'number') return null;
    const vectorized = typeof vectorizedCount === 'number' ? ` · read: ${vectorizedCount} messages` : '';
    const settling = isLatestTurnSettling ? ' · the latest turn waits to settle' : '';
    const fullness = typeof lastFullness === 'number' ? ` · last prompt: ${Math.round(lastFullness * 100)}% of the room (a pass starts at ${thresholdPercent}%)` : '';
    const pass = typeof lastPassMessageCount === 'number' ? ` · last pass: ${lastPassMessageCount} messages` : '';
    return { name: `Chat: ${chatMessageCount} messages${vectorized}${settling}${fullness}${pass}` };
}

/**
 * What the passes are doing for the open chat, as a line with its tone: success, warning, or a plain line while they
 * are paused or VectFox is off.
 */
function stateLine({ state, isVectFoxOn, isAutoSyncPaused, unfinishedWindowCount, noneInUseText, branchOf }) {
    if (state === 'no-chat') return { status: 'warning', text: 'No chat open.' };
    if (state === 'no-collection' && branchOf) {
        return { status: 'warning', parts: [
            { text: 'This chat is a branch of ' },
            { name: `"${branchOf}"` },
            { text: ', a new story to VectFox. It has no memory yet; the first pass offers to fork the parent\'s.' },
        ] };
    }
    if (state === 'no-collection') return { status: 'warning', text: 'Not vectorized yet. The first pass starts it, once a reply\'s prompt gets full.' };
    if (state === 'none-locked') return { status: 'warning', text: `${noneInUseText} Choose one above.` };
    if (!isVectFoxOn) return { icon: 'fa-circle', text: 'Paused while VectFox is off.' };
    if (isAutoSyncPaused) return { icon: 'fa-circle', text: 'Paused for this chat.' };
    if (unfinishedWindowCount > 0) {
        const failed = unfinishedWindowCount === 1 ? '1 window failed and holds no events.' : `${unfinishedWindowCount} windows failed and hold no events.`;
        return { status: 'warning', name: `${failed} Resume in Vectorize Content sends them again.` };
    }
    if (state === 'fully-vectorized') return { status: 'success', text: 'Nothing waits for a pass.' };
    return { status: 'success', text: 'Messages wait for the next pass.' };
}

/**
 * Collection in use here (§1.2 of vectfox-multi-collection-per-chat.md): the open chat's own collections in the in-use
 * switcher, the one in use chosen as the one route gives it (collectionInUse, D18); "None in use here" while none is,
 * as with several locked to the chat, so that each of them can be chosen; then New collection, which opens Vectorize
 * Content on it; nothing for a chat with no collection, which keeps "Not vectorized yet.".
 * @param {Array<{registryKey: string, name: string}>} collections - chatOwnCollections
 * @param {string|null} [inUseKey] - The registry key of the collection in use, from getChatAutoSyncStatus; none while
 *   none is in use
 * @returns {string}
 */
export function autoSyncCollectionMarkup(collections, inUseKey = null) {
    if (!collections.length) return '';
    return field([
        fieldLabel({ text: 'Collection in use here', forId: AUTOSYNC_IN_USE_ID }),
        inUseSwitcherMarkup({
            id: AUTOSYNC_IN_USE_ID,
            title: 'Collection in use here',
            members: collections.map(collection => ({ id: collection.registryKey, name: collection.name })),
            inUseId: inUseKey,
            newText: 'New collection',
        }),
        hint({ text: 'The one EventBase reads and writes in this chat. The others stay as they are.' }),
    ]);
}

/**
 * The status of the passes for the open chat: what they are doing, then the counts behind it.
 *
 * @param {object} status
 * @param {string} status.state - getChatAutoSyncStatus's state
 * @param {boolean} status.isVectFoxOn
 * @param {boolean} [status.isAutoSyncPaused] - The provider rejected the model, so passes wait for Resume
 * @param {number|null} [status.chatMessageCount]
 * @param {number|null} [status.vectorizedCount] - Messages vectorization covers
 * @param {boolean} [status.isLatestTurnSettling] - Up to date but for the newest turn, held back until it settles
 * @param {number} [status.unfinishedWindowCount] - Windows that failed and hold no events
 * @param {string} [status.noneInUseText] - With collections and none in use: why EventBase reads and writes nothing here
 * @param {string|null} [status.branchOf] - With no collection: the chat this one was branched from, as a branch or a
 *   checkpoint is a new story to VectFox (branchParentChatId)
 * @param {number|null} [status.lastFullness] - How full the last reply's prompt was, a share of 1
 * @param {number} [status.thresholdPercent] - Where a pass starts
 * @param {number|null} [status.lastPassMessageCount] - Messages the last pass committed
 * @returns {string}
 */
export function autoSyncStatusMarkup({ state, isVectFoxOn, isAutoSyncPaused = false, chatMessageCount = null, vectorizedCount = null, isLatestTurnSettling = false, unfinishedWindowCount = 0, noneInUseText = '', branchOf = null, lastFullness = null, thresholdPercent = 75, lastPassMessageCount = null }) {
    if (isVectFoxOn && state === 'vectorization-ahead') {
        return resultList({ lines: [
            { status: 'warning', text: 'This chat is shorter than what EventBase read.' },
            { name: `Chat: ${chatMessageCount} messages · read: ${vectorizedCount} messages` },
            { name: `Messages were deleted, a summary replaced some, or the events came from a longer copy of this chat. Passes go on with the chat's new messages, and Ghosting takes out only messages a pass has committed. Sync chat on the Action page reads what EventBase has not read.` },
        ] });
    }
    const line = stateLine({ state, isVectFoxOn, isAutoSyncPaused, unfinishedWindowCount, noneInUseText, branchOf });
    return resultList({ lines: [line, countsLine({ chatMessageCount, vectorizedCount, isLatestTurnSettling, lastFullness, thresholdPercent, lastPassMessageCount })] });
}
