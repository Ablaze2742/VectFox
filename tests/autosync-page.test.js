/**
 * @vitest-environment jsdom
 *
 * The settings panel's AutoSync page on GUI-DNA (src/features/settings-panel/autosync-page-markup.js): every control
 * keeps the id settings-panel.js wires it by, the paused row starts hidden, the cards the wiring hides on Standard
 * without the plugin carry their ids, the start and the watermark, and the event count, have a slider on their box's
 * limits, the size cap carries its own and shows only in the Advanced view, the page holds no switch for auto-sync,
 * the recap or Ghosting, which are always on, the page is drawn from GUI-DNA alone, the status says what the memory
 * passes are doing in each state with the tone that state takes, and Collection in use here lists the open chat's own
 * collections, then New collection (§1.2 of vectfox-multi-collection-per-chat.md).
 */
/* global document -- this file runs under the jsdom environment */

import { beforeEach, describe, expect, it } from 'vitest';

const { AUTOSYNC_IN_USE_ID, autoSyncCollectionMarkup, autoSyncPageMarkup, autoSyncStatusMarkup } = await import('../src/features/settings-panel/autosync-page-markup.js');
const { IN_USE_NEW } = await import('../src/features/settings-panel/in-use-switcher-markup.js');

// The ids settings-panel.js wires on the AutoSync page.
const WIRED_IDS = [
    'VectFox_autosync_collection', 'VectFox_autosync_status', 'VectFox_autosync_paused', 'VectFox_autosync_resume',
    'VectFox_compaction_threshold_percent', 'VectFox_compaction_watermark_percent',
    'VectFox_autosync_popup', 'VectFox_autosync_show_progress_modal', 'VectFox_summarizer_injection_group',
    'VectFox_summarizer_injection_count', 'VectFox_summarizer_injection_max_chars', 'VectFox_summarizer_injection_full_detail',
    'VectFox_eventbase_ghost_group', 'VectFox_eventbase_ghost_readout',
];

// What the page no longer holds: the switches for what is always on, the window and Ghosting's own settings.
const RETIRED_IDS = [
    'VectFox_autosync_enabled', 'VectFox_eventbase_autosync_window_turns', 'VectFox_autosync_window_lock_hint', 'VectFox_summarizer_injection_enabled',
    'VectFox_eventbase_ghost_enabled', 'VectFox_eventbase_ghost_keep_recent', 'VectFox_eventbase_ghost_batch_size', 'VectFox_eventbase_ghost_needs_summarizer',
];

const limitsOf = id => { const box = document.getElementById(id); return [box.min, box.max, box.step]; };

describe('AutoSync page markup', () => {
    beforeEach(() => {
        document.body.innerHTML = `<div id="VectFox_settings">${autoSyncPageMarkup()}</div>`;
    });

    it('gives every wired control its own id, once', () => {
        for (const id of WIRED_IDS) expect(document.querySelectorAll(`#${id}`), id).toHaveLength(1);
        const ids = [...document.querySelectorAll('[id]')].map(element => element.id);
        expect(new Set(ids).size).toBe(ids.length);
    });

    it('holds no switch for auto-sync, the recap or Ghosting, and none of what their switches held', () => {
        for (const id of RETIRED_IDS) expect(document.getElementById(id), id).toBeNull();
    });

    it("shows the recap's size cap only in the Advanced view", () => {
        const advanced = [...document.querySelectorAll('.is-advanced')].map(box => box.querySelector('input[id]').id);
        expect(advanced).toEqual(['VectFox_summarizer_injection_max_chars']);
    });

    it('starts the paused row hidden and the status empty for the wiring to fill', () => {
        expect(document.getElementById('VectFox_autosync_paused').style.display).toBe('none');
        expect(document.getElementById('VectFox_autosync_resume').closest('#VectFox_autosync_paused')).not.toBeNull();
        expect(document.getElementById('VectFox_autosync_status').innerHTML).toBe('');
        expect(document.querySelector('#VectFox_eventbase_ghost_readout .vfx-notice-text')).not.toBeNull();
    });

    it('puts the recap and Ghosting on cards of their own, for the wiring to hide together', () => {
        for (const id of ['VectFox_summarizer_injection_group', 'VectFox_eventbase_ghost_group']) {
            expect(document.getElementById(id).classList.contains('vfx-card'), id).toBe(true);
        }
        expect(document.getElementById('VectFox_summarizer_injection_count').closest('#VectFox_summarizer_injection_group')).not.toBeNull();
        expect(document.getElementById('VectFox_eventbase_ghost_readout').closest('#VectFox_eventbase_ghost_group')).not.toBeNull();
    });

    it("pairs a slider with the start, the watermark and the event count, on their boxes' limits", () => {
        const ranges = [...document.querySelectorAll('.vfx-range[data-vfx-slider-for]')];
        expect(ranges.map(range => range.dataset.vfxSliderFor)).toEqual(['VectFox_compaction_threshold_percent', 'VectFox_compaction_watermark_percent', 'VectFox_summarizer_injection_count']);
        for (const range of ranges) expect([range.min, range.max, range.step], range.dataset.vfxSliderFor).toEqual(limitsOf(range.dataset.vfxSliderFor));
        expect(limitsOf('VectFox_compaction_threshold_percent')).toEqual(['20', '100', '5']);
        expect(limitsOf('VectFox_compaction_watermark_percent')).toEqual(['5', '90', '5']);
        expect(limitsOf('VectFox_summarizer_injection_count')).toEqual(['1', '50', '1']);
        expect(limitsOf('VectFox_summarizer_injection_max_chars')).toEqual(['0', '100000', '500']);
        for (const id of ['VectFox_autosync_popup', 'VectFox_autosync_show_progress_modal', 'VectFox_summarizer_injection_full_detail']) {
            expect(document.getElementById(id).getAttribute('role'), id).toBe('switch');
        }
    });

    it('draws only GUI-DNA classes, with no value labels beside the numbers', () => {
        const classes = [...document.querySelectorAll('[class]')].flatMap(element => [...element.classList]);
        expect(classes.filter(name => !name.startsWith('vfx-') && !name.startsWith('fa-') && !name.startsWith('is-'))).toEqual([]);
        expect(document.querySelector('[id$="_val"]')).toBeNull();
    });
});

describe('Collection in use here (§1.2 of vectfox-multi-collection-per-chat.md)', () => {
    const drawn = (collections, inUseKey) => {
        document.body.innerHTML = autoSyncCollectionMarkup(collections, inUseKey);
        const list = document.getElementById(AUTOSYNC_IN_USE_ID);
        return list && {
            label: document.querySelector(`label[for="${AUTOSYNC_IN_USE_ID}"]`)?.textContent,
            options: [...list.options].map(option => [option.value, option.textContent, option.selected]),
        };
    };

    it("lists the chat's own collections by name, the one in use chosen, then New collection", () => {
        expect(drawn([
            { registryKey: 'qdrant:first', name: '💬 Chat: Harbor Keeper', isLockedHere: false },
            { registryKey: 'qdrant:later', name: 'Harbor <b>Keeper</b> 2', isLockedHere: true },
        ], 'qdrant:later')).toEqual({
            label: 'Collection in use here',
            options: [
                ['qdrant:first', '💬 Chat: Harbor Keeper', false],
                ['qdrant:later', 'Harbor <b>Keeper</b> 2', true],
                [IN_USE_NEW, 'New collection', false],
            ],
        });
        expect(document.querySelector('b')).toBeNull();
    });

    it('opens on None in use here while none is in use, and draws nothing for a chat with no collection', () => {
        expect(drawn([{ registryKey: 'qdrant:first', name: 'Harbor Keeper', isLockedHere: false }]).options)
            .toEqual([['', 'None in use here', true], ['qdrant:first', 'Harbor Keeper', false], [IN_USE_NEW, 'New collection', false]]);
        expect(autoSyncCollectionMarkup([])).toBe('');
    });

    it('opens on None in use here with two locked to the chat, which the route counts as none in use, so either can be chosen', () => {
        expect(drawn([
            { registryKey: 'qdrant:first', name: 'Harbor Keeper', isLockedHere: true },
            { registryKey: 'qdrant:later', name: 'Harbor Keeper 2', isLockedHere: true },
        ], null).options).toEqual([
            ['', 'None in use here', true],
            ['qdrant:first', 'Harbor Keeper', false],
            ['qdrant:later', 'Harbor Keeper 2', false],
            [IN_USE_NEW, 'New collection', false],
        ]);
    });
});

describe('autoSyncStatusMarkup', () => {
    const linesOf = (status) => {
        document.body.innerHTML = autoSyncStatusMarkup(status);
        return [...document.querySelectorAll('.vfx-result-line')].map(line => ({
            tone: ['success', 'warning'].find(tone => line.classList.contains(`is-${tone}`)) ?? 'plain',
            text: line.textContent.trim(),
        }));
    };
    const live = { isVectFoxOn: true, chatMessageCount: 40, vectorizedCount: 38 };

    it('warns with no chat or no events yet, and shows no counts', () => {
        expect(linesOf({ state: 'no-chat', isVectFoxOn: true })).toEqual([{ tone: 'warning', text: 'No chat open.' }]);
        expect(linesOf({ state: 'no-collection', isVectFoxOn: true })).toEqual([{ tone: 'warning', text: "Not vectorized yet. The first pass starts it, once a reply's prompt gets full." }]);
    });

    it('warns that a branch with no events yet is a new story, whose first pass offers a fork, naming the chat it was made from', () => {
        expect(linesOf({ state: 'no-collection', isVectFoxOn: true, branchOf: 'Harbor Keeper <2026-11-20>' })).toEqual([{
            tone: 'warning',
            text: "This chat is a branch of \"Harbor Keeper <2026-11-20>\", a new story to VectFox. It has no memory yet; the first pass offers to fork the parent's.",
        }]);
        expect(document.querySelector('.vfx-result-line').innerHTML).toContain('Harbor Keeper &lt;2026-11-20&gt;');
    });

    it("warns, in the one route's words, that EventBase reads and writes nothing while none of the chat's collections is in use, pointing at the dropdown above", () => {
        const noneInUseText = 'No collection is in use in this chat, so EventBase reads and writes nothing here.';
        expect(linesOf({ state: 'none-locked', isVectFoxOn: true, noneInUseText })).toEqual([
            { tone: 'warning', text: `${noneInUseText} Choose one above.` },
        ]);
    });

    it('says plainly when the passes are paused, with the counts', () => {
        expect(linesOf({ ...live, state: 'fully-vectorized', isVectFoxOn: false })).toEqual([
            { tone: 'plain', text: 'Paused while VectFox is off.' },
            { tone: 'plain', text: 'Chat: 40 messages · read: 38 messages' },
        ]);
        expect(linesOf({ ...live, state: 'partial', isAutoSyncPaused: true })[0]).toEqual({ tone: 'plain', text: 'Paused for this chat.' });
    });

    it('marks a chat with nothing waiting as success, naming a latest turn that waits to settle', () => {
        expect(linesOf({ ...live, state: 'fully-vectorized', isLatestTurnSettling: true })).toEqual([
            { tone: 'success', text: 'Nothing waits for a pass.' },
            { tone: 'plain', text: 'Chat: 40 messages · read: 38 messages · the latest turn waits to settle' },
        ]);
    });

    it('says messages wait for the next pass, as they do between passes, without a warning', () => {
        expect(linesOf({ ...live, state: 'partial' })[0]).toEqual({ tone: 'success', text: 'Messages wait for the next pass.' });
    });

    it('shows how full the last prompt was against where a pass starts, and what the last pass committed', () => {
        expect(linesOf({ ...live, state: 'partial', lastFullness: 0.623, thresholdPercent: 75, lastPassMessageCount: 24 })[1]).toEqual({
            tone: 'plain',
            text: 'Chat: 40 messages · read: 38 messages · last prompt: 62% of the room (a pass starts at 75%) · last pass: 24 messages',
        });
    });

    it('warns about failed windows before a plain backlog, counting them', () => {
        expect(linesOf({ ...live, state: 'partial', unfinishedWindowCount: 1 })[0]).toEqual({ tone: 'warning', text: '1 window failed and holds no events. Resume in Vectorize Content sends them again.' });
        expect(linesOf({ ...live, state: 'partial', unfinishedWindowCount: 3 })[0].text).toBe('3 windows failed and hold no events. Resume in Vectorize Content sends them again.');
    });

    it('says a chat is shorter than what EventBase read, and what the passes, Ghosting and Sync chat do then', () => {
        expect(linesOf({ ...live, state: 'vectorization-ahead', vectorizedCount: 52 })).toEqual([
            { tone: 'warning', text: 'This chat is shorter than what EventBase read.' },
            { tone: 'plain', text: 'Chat: 40 messages · read: 52 messages' },
            { tone: 'plain', text: "Messages were deleted, a summary replaced some, or the events came from a longer copy of this chat. Passes go on with the chat's new messages, and Ghosting takes out only messages a pass has committed. Sync chat on the Action page reads what EventBase has not read." },
        ]);
    });

    it('gives the state line an icon and the counts none', () => {
        document.body.innerHTML = autoSyncStatusMarkup({ ...live, state: 'fully-vectorized' });
        const lines = [...document.querySelectorAll('.vfx-result-line')];
        expect(lines.map(line => line.querySelectorAll('i').length)).toEqual([1, 0]);
    });
});
