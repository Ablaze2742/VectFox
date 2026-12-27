/**
 * ============================================================================
 * VectFox SETTINGS PANEL
 * ============================================================================
 * Mounts the settings panel in SillyTavern's Extensions drawer and binds every
 * page's controls and action buttons
 *
 * @author Kritblade
 * ============================================================================
 */

import { saveSettingsDebounced, extension_settings } from '../../sillytavern/settings.js';
import { eventSource, event_types } from '../../sillytavern/events.js';
import { getRequestHeaders } from '../../sillytavern/requests.js';
import { clearKeyBox, OPENROUTER_KEY_BOX, QDRANT_KEY_BOX, VLLM_KEY_BOX, wireKeyBox } from './api-key-boxes.js';
import {
    getOpenRouterApiKey,
    getCustomApiKey,
    fetchQdrantApiKeyPresence,
} from '../../shared/api-keys.js';
import { resetBackendHealth } from '../vector-backend/index.js';
import { isVectFoxEnabled } from '../../shared/feature-gate.js';
import {
    DEFAULT_ROLLING_SUMMARY_PROMPT, MIN_THRESHOLD_GAP_PERCENT, collectionInUse, compactionPercentsOf, describeStoryLinkPass, hideStoryArcPage, linkEstimateText, linkParallelCallsOf, linkPassChoices, readStoryLinkCoverage, rebuildSummary, runStoryLinkPass,
    showNoCollectionInUse, showStoryArcPage, storyArcPageMarkup, storyLinkPill, storyLinkStatusMarkup, wireStoryArcPage,
} from '../eventbase/index.js';
import { getHealthPillHtml, refreshHealthPill } from '../diagnostics/index.js';
import { keyCallsAtOnceOf, pickTimeoutSecondsOf } from '../lorebase/index.js';
import { PANEL_TABS, panelNavMarkup, panelPageMarkup, vectfoxOffNoticeMarkup } from './panel-shell-markup.js';
import { wireSettingsPanel } from './panel-shell.js';
import { drawerLauncherMarkup } from './drawer-launcher-markup.js';
import { actionPageMarkup, masterSwitchPillsMarkup } from './action-page-markup.js';
import { agentModePageMarkup } from './agentmode-page-markup.js';
import { bindCollectionInUse } from './autosync-collection-in-use.js';
import { autoSyncCollectionMarkup, autoSyncPageMarkup, autoSyncStatusMarkup } from './autosync-page-markup.js';
import { corePageMarkup } from './core-page-markup.js';
import { chatHistoryPageMarkup } from './chathistory-page-markup.js';
import { publicApiPageMarkup } from './publicapi-page-markup.js';
import { bindPublicApiWritesCard, refreshPublicApiWritesCard } from './publicapi-writes-card.js';
import { ragPageMarkup } from './rag-page-markup.js';
import { bindEntityLoreCard, refreshEntityLoreCard } from './entity-lore-card.js';
import { bindLoreBaseAccuracy } from './lorebase-accuracy-setting.js';
import { bindLoreBaseBooksCard, refreshLoreBaseBooks } from './lorebase-books-card.js';
import { bindLoreBaseModelCard, refreshLoreBaseModelCard } from './lorebase-model-card.js';
import { bindLoreBaseTester, refreshLoreBaseTester } from './lorebase-tester-card.js';
import { worldInfoPageMarkup } from './worldinfo-page-markup.js';
import { bindNumberSetting } from './number-setting.js';
import { wireConnectionRows } from './connection-rows.js';
import { wireActionPage } from './action-page.js';
import { redactKeyMaterial } from '../../shared/server-error-text.js';
import { checkPluginAvailable } from '../../shared/similharity-plugin.js';
import {
    CJK_TOKENIZER_MODES,
    setCjkTokenizerMode,
    ensureJiebaTokenizerLoaded,
    ensureJiebaTwLoaded,
    LANGUAGE_MODES,
} from '../keyword-search/index.js';
import {
    RETRIEVAL_TIMEOUT_DEFAULT_MS,
    RETRIEVAL_TIMEOUT_MIN_MS,
    RETRIEVAL_TIMEOUT_MAX_MS,
} from '../../shared/constants.js';
import {
    resolveRetrievalTimeoutMs,
    resolveAgenticPlannerTimeoutMs,
    resolveAgenticQueryTimeoutMs,
    resolveAgenticMaxTokens,
    resolveStoryArcMaxTokens,
} from '../../shared/retrieval-budget.js';
import { log } from '../../sillytavern/log.js';

/**
 * The GUI-DNA shell: the rail and every page, each built by its own markup file.
 *
 * @returns {string}
 */
function panelMarkup() {
    const pages = [
        panelPageMarkup('core', corePageMarkup({
            languageModes: LANGUAGE_MODES,
            retrievalTimeout: { minMs: RETRIEVAL_TIMEOUT_MIN_MS, maxMs: RETRIEVAL_TIMEOUT_MAX_MS, defaultMs: RETRIEVAL_TIMEOUT_DEFAULT_MS },
        })),
        panelPageMarkup('rag', ragPageMarkup()),
        panelPageMarkup('worldinfo', worldInfoPageMarkup()),
        panelPageMarkup('autosync', autoSyncPageMarkup()),
        panelPageMarkup('action', actionPageMarkup(), { status: `${masterSwitchPillsMarkup()}${getHealthPillHtml()}` }),
        panelPageMarkup('chathistory', chatHistoryPageMarkup()),
        storyArcPageMarkup({ notice: vectfoxOffNoticeMarkup() }),
        panelPageMarkup('agentmode', agentModePageMarkup()),
        panelPageMarkup('publicapi', publicApiPageMarkup()),
    ];
    return `<div id="VectFox_settings" class="vfx-ui vfx-shell">${panelNavMarkup()}<main class="vfx-main">${pages.join('')}</main></div>`;
}

/**
 * Put VectFox's launcher in SillyTavern's Extensions drawer, with the panel closed in its holder, and wire every page
 * and the shell.
 *
 * @param {string} containerId - The drawer column the launcher joins
 * @param {object} settings - VectFox settings object
 * @param {object} callbacks - Object containing callback functions
 * @param {Function} callbacks.runNetworkStartup - Re-runs the off-box startup work (src/app/network-startup.js) when
 *     the master switch turns back on
 * @param {object} callbacks.publicApiWrites - The public API's answers to other extensions' writes and its reader of
 *     Suppress all warnings, for the PublicAPI page (bindPublicApiWritesCard)
 */
export function mountSettingsPanel(containerId, settings, callbacks) {
    // Ensure extension_settings.vectfox exists before any UI event handlers fire
    if (!extension_settings.vectfox) {
        extension_settings.vectfox = {};
    }

    $(`#${containerId}`).append(drawerLauncherMarkup(panelMarkup()));

    bindSettingsEvents(settings, callbacks);

    // The shell: the rail, the theme switch, and the dialog the panel opens in
    wireSettingsPanel(panelTabsWithHooks(), settings);

    // The Action page's health pill answers once at load; while VectFox is off, switching it on probes.
    if (isVectFoxEnabled()) void refreshHealthPill();

    log.verbose('VectFox UI: settings panel mounted');
}

/** Every page of the panel, with what runs as it shows or hides (panel-shell.js). */
function panelTabsWithHooks() {
    const hooks = {
        action: { onOpen: refreshHealthPill },
        autosync: { onOpen: () => refreshAutoSyncCheckbox(extension_settings.vectfox) },
        worldinfo: {
            onOpen: () => {
                refreshLoreBaseBooks();
                refreshLoreBaseModelCard();
                refreshLoreBaseTester();
                refreshEntityLoreCard();
            },
        },
        storyarc: {
            onOpen: () => {
                refreshStoryLinkStatus(extension_settings.vectfox);
                return showStoryArcPage();
            },
            onClose: hideStoryArcPage,
        },
        publicapi: { onOpen: refreshPublicApiWritesCard },
    };
    return PANEL_TABS.map(tab => ({ name: tab.name, ...hooks[tab.name] }));
}

/** The pill's status classes, one at a time (storyLinkPill). */
const LINK_PILL_STATUS_CLASSES = 'is-accent is-success is-warning is-danger';

/**
 * Show how far the collection in use is linked, in the StoryArc tab: the links line and the pill, green with every
 * event decided, yellow with some, red with none (storyLinkStatusMarkup); the pill hidden on a problem.
 */
async function refreshStoryLinkStatus(settings) {
    const $status = $('#VectFox_story_arc_link_status');
    const $pill = $('#VectFox_story_arc_link_pill');
    let coverage;
    try {
        coverage = await readStoryLinkCoverage(settings);
    } catch (err) {
        log.warn('VectFox StoryArc: could not read link status:', err);
        coverage = { problem: 'Could not read this chat\'s links. See the console.' };
    }
    $status.html(storyLinkStatusMarkup(coverage));
    if (coverage.problem) {
        $pill.hide();
        return;
    }
    const pill = storyLinkPill(coverage);
    $pill.removeClass(LINK_PILL_STATUS_CLASSES).addClass(`is-${pill.status}`).text(pill.text).show();
}

/** Show a link pass's cost, and run it if the player accepts, with as many events at once as the card's slider says. */
async function _runStoryLinkButton(settings) {
    const parallelCalls = linkParallelCallsOf($('#VectFox_story_arc_link_parallel_calls').val());
    const pass = await describeStoryLinkPass(settings, parallelCalls);
    if (pass.noneInUse) {
        showNoCollectionInUse(pass.noneInUse, 'Regenerate links sent nothing');
        return;
    }
    if (pass.problem) {
        toastr.warning(pass.problem, 'VectFox StoryArc');
        return;
    }
    const { collectionId, collectionName, coverage, allEstimate, undecidedEstimate, model } = pass;
    const hasUndecided = undecidedEstimate.eventCount > 0;
    const hasDecided = coverage.decidedCount > 0;
    const { choicePopup } = await import('../../sillytavern/popup.js');
    const choice = await choicePopup([
        { icon: 'fa-diagram-project', text: 'Regenerate StoryArc links?' },
        { text: 'Collection:', name: collectionName },
        { parts: [{ text: "Each event's text goes to " }, { name: model }, { text: ' once, along with up to 13 earlier events.' }] },
        ...(hasUndecided ? [{ text: 'Events with no decision yet:', name: linkEstimateText(undecidedEstimate) }] : []),
        ...(hasDecided ? [{ text: 'All events, replacing their links:', name: linkEstimateText(allEstimate) }] : []),
        { text: 'Estimated from one chat on GPT-6 Luna, and a model that thinks more costs more. You can stop at any time, and finished events keep their links.' },
    ], {
        choices: linkPassChoices({ undecidedCount: undecidedEstimate.eventCount, decidedCount: coverage.decidedCount, totalCount: allEstimate.eventCount }),
    });
    if (!choice) return;
    await runStoryLinkPass({ collectionId, settings, shouldRelinkDecided: choice === 'all', parallelCalls });
}

/**
 * Paint the AutoSync page for the open chat: the collection in use here, the status of its passes and the Resume row
 * that shows while the provider's rejection has paused them. Pure UI mirror: it changes no setting and no lock.
 * (Its name is from before the page had a switch.)
 *
 * @param {object} settings - VectFox settings
 */
export async function refreshAutoSyncCheckbox(settings) {
    const $status = $('#VectFox_autosync_status');
    const $paused = $('#VectFox_autosync_paused');

    const { branchParentChatId, chatOwnCollections, getChatPassStatus } = await import('../eventbase/index.js');

    // While VectFox is disabled this refresh only reads cached state: no backend call, no diagnostics. It still runs so
    // the page matches the current chat. The master switch refreshes again when VectFox is turned back on.
    const isVectFoxOn = isVectFoxEnabled(settings);
    const status = await getChatPassStatus(settings, { shouldProbeBackend: isVectFoxOn });
    // Collection in use here, over the chat's own collections (§1.2 of vectfox-multi-collection-per-chat.md), the one in
    // use chosen as the route gives it: a status with a collection in use carries its registry key.
    $('#VectFox_autosync_collection').html(autoSyncCollectionMarkup(
        status.state === 'no-chat' ? [] : status.collections ?? chatOwnCollections(settings),
        status.registryKey ?? null,
    ));

    // No chat, a chat with no EventBase collection yet, or one with none of its collections locked to it: nothing a
    // pass could run on. A branch or a checkpoint with none says it is one, as it never uses its parent's.
    if (status.state === 'no-chat' || status.state === 'no-collection' || status.state === 'none-locked') {
        $paused.hide();
        const branchOf = status.state === 'no-collection' ? branchParentChatId() : null;
        $status.html(autoSyncStatusMarkup({ state: status.state, isVectFoxOn, noneInUseText: status.noneInUseText, branchOf }));
        return;
    }

    // How far vectorization reaches (getChatAutoSyncStatus's readMessageCount): the live tip, kept current by the
    // ingestion loop, before the marker, which stays where the collection was first read and stands in only while the
    // tip cache is empty and the probe found no events.
    const vectorizedCount = status.readMessageCount;
    // Settle/commit lag: when fully synced, the active last turn is held back (it is already in
    // live context), so vectorization can sit one turn behind the chat without being a backlog.
    // See InternalProject/Vectfox/plans/executed/autosync-settle-lag.md.
    const settleGap = (typeof status.chatMessageCount === 'number' && vectorizedCount !== null)
        ? status.chatMessageCount - vectorizedCount
        : 0;
    $paused.toggle(isVectFoxOn && status.isAutoSyncPaused === true);
    $status.html(autoSyncStatusMarkup({
        state: status.state,
        isVectFoxOn,
        isAutoSyncPaused: status.isAutoSyncPaused,
        chatMessageCount: typeof status.chatMessageCount === 'number' ? status.chatMessageCount : null,
        vectorizedCount,
        isLatestTurnSettling: isVectFoxOn && status.state === 'fully-vectorized' && settleGap > 0,
        unfinishedWindowCount: status.unfinishedWindowCount,
        lastFullness: status.lastFullness,
        thresholdPercent: compactionPercentsOf(settings).thresholdPercent,
        lastPassMessageCount: status.lastPassMessageCount,
    }));
}

/**
 * Binds event handlers to UI elements
 * @param {object} settings - VectFox settings object
 * @param {object} callbacks - Callback functions
 */
function bindSettingsEvents(settings, callbacks) {
    // Forward-declared so the vector-backend change handler can call it; the
    // real implementation is assigned later when the EventBase weight inputs
    // are wired up. The optional-call `?.()` at the call site guards against
    // any backend-change event that fires before assignment.
    let _refreshCosineWeightAvailability = null;
    // Forward-declared like the cosine helper above. Hides the Summarizer Injection
    // and Ghosting cards on standard+no-plugin (its listChunks returns no metadata).
    let _refreshSummarizerInjectionAvailability = null;

    // The Action page: the master switch, its tools, the debug switches and the danger zone.
    wireActionPage(settings, { refreshAutoSyncCheckbox, runNetworkStartup: callbacks.runNetworkStartup });

    // Collection in use here: the one the passes read and write in this chat.
    bindCollectionInUse(settings, refreshAutoSyncCheckbox);

    // Resume: the provider rejected the EventBase model and paused this chat's passes. Fixing the model comes first, in
    // the ChatHistory page's connection; Resume lets the next full reply start a pass again.
    $('#VectFox_autosync_resume').on('click', async () => {
        const { collectionInUse, forgetDeclinedChats } = await import('../eventbase/index.js');
        const { setCollectionAutoSyncPaused } = await import('../collections/index.js');
        const collection = collectionInUse(settings).collection;
        if (collection) setCollectionAutoSyncPaused(collection.registryKey, false);
        forgetDeclinedChats();
        log.lifecycle(`VectFox: passes resumed for ${collection?.registryKey ?? '(no collection)'}`);
        await refreshAutoSyncCheckbox(settings);
        document.dispatchEvent(new CustomEvent('vectfox:collections-updated'));
    });

    // The EventBase model's Provider, and its profile rows: connection-rows.js.
    $('#VectFox_summarize_model')
        .val(settings.chat_model || '')
        .on('input change', function() {
            // Bind 'input' too — 'change' alone only fires on blur, so clicking Vectorize
            // immediately after typing would skip the save.
            settings.chat_model = String($(this).val()).trim();
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Request-shape switches for reasoning models. Global on purpose — they
    // describe the chat endpoint, not one feature, and every LLM path reads them
    // through resolveModelParameterStyle(). See src/features/llm-provider/llm-provider-call.js.
    $('#VectFox_should_send_temperature')
        .prop('checked', settings.should_send_temperature !== false)
        .on('change', function() {
            settings.should_send_temperature = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    $('#VectFox_should_use_max_completion_tokens')
        .prop('checked', settings.should_use_max_completion_tokens === true)
        .on('change', function() {
            settings.should_use_max_completion_tokens = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    $('#VectFox_should_disable_thinking')
        .prop('checked', settings.should_disable_thinking !== false)
        .on('change', function() {
            settings.should_disable_thinking = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // "Choose" button — fetches model list from the configured provider and populates a dropdown
    $('#VectFox_summarize_model_choose').on('click', async function() {
        const $btn = $(this);
        const $list = $('#VectFox_summarize_model_list');
        const $input = $('#VectFox_summarize_model');
        const provider = settings.chat_provider || 'openrouter';

        const originalHtml = $btn.html();
        $btn.prop('disabled', true).html('<i class="fa-solid fa-spinner fa-spin"></i> Loading…');

        try {
            let models = [];

            if (provider === 'openrouter') {
                // OpenRouter /models is a public endpoint — no auth required for listing
                const resp = await fetch('https://openrouter.ai/api/v1/models', { method: 'GET' });
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                const data = await resp.json();
                models = (data?.data || []).map(m => ({ id: m.id, label: m.name ? `${m.id} — ${m.name}` : m.id }));
            } else if (provider === 'vllm') {
                // Send the URL verbatim (trailing slash trimmed only). ST's /status
                // does urlJoin(custom_url, '/models'), appending '/models' to exactly
                // what we pass — it does NOT re-insert a version segment. Stripping a
                // trailing '/v1' here made ST call <host>/models instead of
                // <host>/v1/models, breaking model listing on every standard
                // OpenAI-compatible endpoint (vLLM, OpenRouter, etc.). The summarizer
                // and embedding call sites already pass the user's '/v1' through; this
                // matches them. See GitHub issue #8.
                const baseUrl = (settings.chat_vllm_url || '').trim().replace(/\/+$/, '');
                if (!baseUrl) {
                    toastr.error('Set the vLLM Base URL first.', 'vLLM not configured');
                    return;
                }
                // Route through ST's chat-completions /status endpoint, which
                // fetches ${apiUrl}/models server-side using SECRET_KEYS.CUSTOM.
                // The browser only sees the key masked, so a direct fetch with a
                // Bearer header would 401. Same proxy pattern as the extractors'
                // _callVLLM.
                const resp = await fetch('/api/backends/chat-completions/status', {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({
                        chat_completion_source: 'custom',
                        custom_url: baseUrl,
                    }),
                });
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                const data = await resp.json();
                // ST's /status returns `{ error: true, data: <upstreamBody> }`
                // when the upstream endpoint rejects the request (auth, bad
                // URL, etc.). Surface the upstream detail so the user can act
                // on it — generic "fetch failed" hides which side broke. A
                // provider can quote the key it refused, so the detail is
                // logged and shown with anything key-shaped removed.
                if (data?.error === true) {
                    const detail = data.data
                        ? redactKeyMaterial(typeof data.data === 'string' ? data.data : JSON.stringify(data.data))
                        : '(no detail returned)';
                    log.warn('[VectFox] Upstream rejected model-list request:', detail);
                    // Common cause is the endpoint not exposing /v1/models at all
                    // (siliconflow, some hosted vLLM-compatible providers do this
                    // even when /v1/chat/completions and /v1/embeddings work fine
                    // with the same key). Summarize still works — type the model
                    // name manually instead of using the Choose button.
                    throw new Error(`Upstream /v1/models rejected the request. Detail: ${detail.slice(0, 200)}. If embedding/summarize works with this URL+key, the endpoint probably just doesn't expose model listing — type the model name manually.`);
                }
                // OpenAI standard: `{ data: [...] }`, Cohere: `{ models: [...] }`,
                // some bare endpoints return an array directly.
                const arr = Array.isArray(data) ? data
                          : Array.isArray(data?.data) ? data.data
                          : Array.isArray(data?.models) ? data.models
                          : null;
                if (!arr) {
                    log.warn('[VectFox] Model list response shape unrecognized:', data);
                    throw new Error(`Unrecognized model-list response shape (top-level keys: ${Object.keys(data || {}).join(',') || 'none'})`);
                }
                models = arr
                    .filter(m => m && (m.id || m.name))
                    .map(m => ({ id: m.id || m.name, label: m.id || m.name }));
            } else {
                toastr.warning(`Choose is not supported for provider "${provider}".`);
                return;
            }

            if (!models.length) {
                toastr.warning('Provider returned no models.');
                return;
            }

            models.sort((a, b) => a.id.localeCompare(b.id));

            const currentValue = String($input.val() || '').trim();
            const options = ['<option value="">— Select a model —</option>']
                .concat(models.map(m => {
                    const selected = m.id === currentValue ? ' selected' : '';
                    return `<option value="${$('<div>').text(m.id).html()}"${selected}>${$('<div>').text(m.label).html()}</option>`;
                }));

            $list.html(options.join('')).show();
            log.lifecycle(`VectFox: loaded ${models.length} models from ${provider}.`);
        } catch (err) {
            log.error('[VectFox] Model list fetch failed:', err);
            toastr.error(`Could not fetch model list: ${err?.message || err}`);
        } finally {
            $btn.prop('disabled', false).html(originalHtml);
        }
    });

    $('#VectFox_summarize_model_list').on('change', function() {
        const value = String($(this).val() || '').trim();
        if (!value) return;
        $('#VectFox_summarize_model').val(value).trigger('change');
        $(this).hide();
    });

    $('#VectFox_summarize_vllm_url')
        .val(settings.chat_vllm_url || '')
        .on('change', function() {
            settings.chat_vllm_url = String($(this).val()).trim();
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // vLLM API key (summarize input). One key serves chat and embedding: it is written to
    // SECRET_KEYS.CUSTOM, the slot SillyTavern's Custom (OpenAI-compatible) chat source uses, for the
    // summarize and Agent Mode calls that go through /api/backends/chat-completions/generate with
    // `chat_completion_source: 'custom'`, and to SECRET_KEYS.VLLM for embedding. The key stays
    // server-side, and the input says only "Key saved": SillyTavern's masked value ends with the key's last
    // characters, so no part of it is shown. See src/shared/api-keys.js.
    //
    // Each display function also listens for the `vectfox:vllm-key-changed` event, so saving the key in
    // any of the three inputs updates all three placeholders.
    const updateSummarizeVllmKeyDisplay = () => {
        const savedKey = getCustomApiKey();
        if (savedKey) {
            $('#VectFox_summarize_vllm_apikey').attr('placeholder', 'Key saved');
        } else {
            $('#VectFox_summarize_vllm_apikey').attr('placeholder', 'Blank for a server that needs none');
        }
    };
    updateSummarizeVllmKeyDisplay();
    $(document).on('vectfox:vllm-key-changed', updateSummarizeVllmKeyDisplay);
    wireKeyBox('#VectFox_summarize_vllm_apikey', VLLM_KEY_BOX);

    // OpenRouter API key (summarize input). One key serves embedding, summarize and Agent Mode: it is
    // written to SECRET_KEYS.OPENROUTER, the slot SillyTavern's own connection profiles use. The key
    // stays server-side; the input says only "Key saved", and chat-completion calls go through
    // SillyTavern's /api/backends/chat-completions/generate proxy, which reads it. See
    // src/shared/api-keys.js.
    //
    // Each display function also listens for the `vectfox:openrouter-key-changed` event, so saving the
    // key in any of the three inputs updates all three placeholders.
    const updateSummarizeORKeyDisplay = () => {
        const savedKey = getOpenRouterApiKey();
        if (savedKey) {
            $('#VectFox_summarize_openrouter_apikey').attr('placeholder', 'Key saved');
        } else {
            $('#VectFox_summarize_openrouter_apikey').attr('placeholder', 'Paste a key to save it');
        }
    };
    updateSummarizeORKeyDisplay();
    $(document).on('vectfox:openrouter-key-changed', updateSummarizeORKeyDisplay);
    wireKeyBox('#VectFox_summarize_openrouter_apikey', OPENROUTER_KEY_BOX);

    // ─── AgentMode page ────────────────────────────────────────────────────
    // The planner's Provider, which rows it shows, and its profile rows: connection-rows.js.
    $('#VectFox_agentic_retrieval_enabled')
        .prop('checked', !!settings.agentic_retrieval_enabled)
        .on('change', function() {
            settings.agentic_retrieval_enabled = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    $('#VectFox_story_arc_mode_enabled')
        .prop('checked', !!settings.story_arc_mode_enabled)
        .on('change', function() {
            settings.story_arc_mode_enabled = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    $('#VectFox_story_arc_link_model')
        .val(settings.story_arc_link_model)
        .on('input change', function() {
            settings.story_arc_link_model = String($(this).val()).trim();
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    bindNumberSetting(settings, { id: 'VectFox_story_arc_block_scale', key: 'story_arc_block_scale', initial: settings.story_arc_block_scale });
    bindNumberSetting(settings, { id: 'VectFox_story_arc_max_tokens', key: 'story_arc_max_tokens', initial: resolveStoryArcMaxTokens(settings), isInteger: true });

    wireStoryArcPage(settings);

    $('#VectFox_story_arc_regenerate_links').on('click', async function() {
        const $button = $(this).prop('disabled', true);
        try {
            await _runStoryLinkButton(settings);
        } catch (err) {
            log.error('VectFox StoryArc: link pass failed:', err);
            toastr.error(`Link pass failed: ${err.message}`, 'VectFox StoryArc');
        } finally {
            $button.prop('disabled', false);
            refreshStoryLinkStatus(settings);
        }
    });

    // ─── PublicAPI page ────────────────────────────────────────────────────
    // The public API marks the signal of each LLM call's request while this is on (public-api.js).
    $('#VectFox_own_request_mark_enabled')
        .prop('checked', settings.own_request_mark_enabled === true)
        .on('change', function() {
            settings.own_request_mark_enabled = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });
    // Suppress all warnings and the page load's answers to other extensions' writes.
    bindPublicApiWritesCard(settings, callbacks.publicApiWrites);

    $('#VectFox_agentic_model')
        .val(settings.agent_model || '')
        .on('input change', function() {
            settings.agent_model = String($(this).val()).trim();
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Agent Mode OpenRouter input — writes SECRET_KEYS.OPENROUTER, the slot the
    // Embedding and Summarize inputs share: one OpenRouter key everywhere.
    const updateAgenticORKeyDisplay = () => {
        const savedKey = getOpenRouterApiKey();
        if (savedKey) {
            $('#VectFox_agentic_openrouter_apikey').attr('placeholder', 'Key saved');
        } else {
            $('#VectFox_agentic_openrouter_apikey').attr('placeholder', 'Paste a key to save it');
        }
    };
    updateAgenticORKeyDisplay();
    $(document).on('vectfox:openrouter-key-changed', updateAgenticORKeyDisplay);
    wireKeyBox('#VectFox_agentic_openrouter_apikey', OPENROUTER_KEY_BOX);

    $('#VectFox_agentic_vllm_url')
        .val(settings.agent_vllm_url || '')
        .on('change', function() {
            settings.agent_vllm_url = String($(this).val()).trim();
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Agent Mode vLLM input — writes SECRET_KEYS.CUSTOM (read by the chat-side
    // proxy, `chat_completion_source: 'custom'`) and SECRET_KEYS.VLLM (read by
    // embedding), the same two slots the Embedding and Summarize vLLM inputs write.
    const updateAgenticVllmKeyDisplay = () => {
        const savedKey = getCustomApiKey();
        if (savedKey) {
            $('#VectFox_agentic_vllm_apikey').attr('placeholder', 'Key saved');
        } else {
            $('#VectFox_agentic_vllm_apikey').attr('placeholder', 'Blank for a server that needs none');
        }
    };
    updateAgenticVllmKeyDisplay();
    $(document).on('vectfox:vllm-key-changed', updateAgenticVllmKeyDisplay);
    wireKeyBox('#VectFox_agentic_vllm_apikey', VLLM_KEY_BOX);

    // The 6 trash buttons (Embedding, Summarize and Agent Mode, for OpenRouter and vLLM) each delete the key their
    // provider uses now in every slot its key box saves in (api-key-boxes.js).
    ['#VectFox_openrouter_apikey_clear', '#VectFox_summarize_openrouter_apikey_clear', '#VectFox_agentic_openrouter_apikey_clear']
        .forEach(sel => $(sel).on('click', () => clearKeyBox(OPENROUTER_KEY_BOX)));
    ['#VectFox_vllm_api_key_clear', '#VectFox_summarize_vllm_apikey_clear', '#VectFox_agentic_vllm_apikey_clear']
        .forEach(sel => $(sel).on('click', () => clearKeyBox(VLLM_KEY_BOX)));

    bindNumberSetting(settings, { id: 'VectFox_agentic_chat_depth', key: 'agentic_retrieval_chat_depth', initial: settings.agentic_retrieval_chat_depth ?? 3, isInteger: true });
    bindNumberSetting(settings, { id: 'VectFox_agentic_max_queries', key: 'agentic_retrieval_max_queries', initial: settings.agentic_retrieval_max_queries ?? 6, isInteger: true });

    // The two timeouts and the token cap clamp through the same resolvers the retrieval
    // path uses, so what a box accepts and what the budget honors can never drift apart.
    $('#VectFox_agentic_timeout')
        .val(resolveAgenticPlannerTimeoutMs(settings))
        .on('change input', function() {
            settings.agentic_retrieval_timeout_ms = resolveAgenticPlannerTimeoutMs({ agentic_retrieval_timeout_ms: $(this).val() });
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    $('#VectFox_agentic_query_timeout')
        .val(resolveAgenticQueryTimeoutMs(settings))
        .on('change input', function() {
            settings.agentic_retrieval_query_timeout_ms = resolveAgenticQueryTimeoutMs({ agentic_retrieval_query_timeout_ms: $(this).val() });
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    $('#VectFox_agentic_max_tokens')
        .val(resolveAgenticMaxTokens(settings))
        .on('change input', function() {
            settings.agentic_retrieval_max_tokens = resolveAgenticMaxTokens({ agentic_retrieval_max_tokens: $(this).val() });
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });


    // Helper: update visibility of native-hybrid-dependent UI elements
    function updateNativeHybridUI() {
        const backend       = settings.vector_backend || 'standard';
        const method        = settings.keyword_scoring_method || 'hybrid';
        const supportsNative = backend === 'qdrant';
        const preferNative  = settings.hybrid_native_prefer !== false;
        const nativeActive  = supportsNative && preferNative;        // A3
        const isHybridMode  = !nativeActive && method === 'hybrid';  // A2 (or Qdrant+prefer=false fallback)

        // Keyword scoring method dropdown vs static "native active" notice
        $('#VectFox_keyword_method_section').toggle(!nativeActive);
        $('#VectFox_native_hybrid_info').toggle(nativeActive);

        // BM25 k1/b: visible whenever client-side BM25 logic runs (A1 or A2)
        $('#VectFox_bm25_params').toggle(!nativeActive);

        // Fusion Method + RRF K: visible only for A2 (Standard + Hybrid). A3 (Qdrant) ignores
        // these — Qdrant always runs server-side RRF with its own internal k constant — so the
        // controls would just confuse Qdrant users.
        $('#VectFox_hybrid_params').toggle(isHybridMode);

        // Query keyword budget (Core page, Keyword scoring): read by client-side BM25, so A1 and A2
        $('#VectFox_hybrid_keyword_budget_wrapper').toggle(!nativeActive);

        // Native rerank checkbox: Qdrant only
        $('#VectFox_eventbase_native_rerank_wrapper').toggle(supportsNative);
    }

    // Apply backend-specific hybrid defaults when backend changes or on first load.
    // Only rewrites settings that make sense for the new backend — does not touch user-tuned values
    // like rrf_k, vector/text weights, or BM25 k1/b.
    function applyBackendHybridDefaults(backend) {
        const isNative = backend === 'qdrant';
        if (isNative) {
            // Qdrant: prefer native hybrid, RRF fusion
            settings.hybrid_native_prefer = true;
            settings.hybrid_fusion_method = settings.hybrid_fusion_method || 'rrf';
        } else {
            // Standard: no native hybrid, BM25 fast re-rank, RRF fusion
            settings.hybrid_native_prefer = false;
            settings.keyword_scoring_method = settings.keyword_scoring_method || 'hybrid';
            settings.hybrid_fusion_method = settings.hybrid_fusion_method || 'rrf';
        }
        // Sync UI controls
        $('#VectFox_keyword_scoring_method').val(settings.keyword_scoring_method || 'hybrid');
        $('#VectFox_hybrid_fusion_method').val(settings.hybrid_fusion_method || 'rrf');
        Object.assign(extension_settings.vectfox, settings);
        saveSettingsDebounced();
    }

    // Helper: gate the Qdrant backend on the Similharity server plugin being
    // installed. Qdrant depends entirely on the plugin's /api/plugins/similharity/...
    // endpoints, so when the plugin is absent we must prevent the user
    // from landing on Qdrant at all. Standard backend can fall back to ST's
    // native Vectors extension, but Qdrant cannot run without the plugin.
    //
    // Enforcement (called on init and after every dropdown change):
    //   1. Disable the <option value="qdrant"> so it can't be picked while the
    //      plugin is missing.
    //   2. If the current selection IS qdrant but the plugin is missing, revert
    //      to standard, persist it, and re-sync the dependent UI.
    //   3. Show/hide the red plugin-missing hint accordingly.
    // Returns true if it forced a revert (caller may need to re-run side effects).
    async function _refreshQdrantPluginAvailability() {
        const $err = $('#VectFox_qdrant_plugin_error');
        const pluginUp = await checkPluginAvailable();

        // 1. Bar selecting Qdrant up front when the plugin is absent.
        $('#VectFox_vector_backend option[value="qdrant"]').prop('disabled', !pluginUp);

        // Persistent "why is Qdrant disabled?" notice (with install link) —
        // visible whenever the plugin is missing, regardless of current backend.
        $('#VectFox_qdrant_plugin_notice').toggle(!pluginUp);

        const backend = settings.vector_backend || 'standard';
        const mustRevert = backend === 'qdrant' && !pluginUp;

        // 3. Red hint visible only while we're (briefly) on qdrant without a plugin.
        if ($err.length) $err.toggle(mustRevert);

        // 2. Force the selection back to Standard.
        if (mustRevert) {
            settings.vector_backend = 'standard';
            $('#VectFox_vector_backend').val('standard');
            $('#VectFox_qdrant_settings').hide();
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
            toastr.warning(
                'Qdrant requires the Similharity server plugin, which is not installed. Switched back to Standard (ST Vectra). Install the plugin to use Qdrant.',
                'VectFox — Qdrant unavailable',
                { timeOut: 8000 }
            );
        }
        return mustRevert;
    }

    // Vector backend selection
    $('#VectFox_vector_backend')
        .val(settings.vector_backend || 'qdrant')
        .on('change', async function() {
            settings.vector_backend = String($(this).val());

            // Show/hide Qdrant settings
            if (settings.vector_backend === 'qdrant') {
                $('#VectFox_qdrant_settings').show();
            } else {
                $('#VectFox_qdrant_settings').hide();
            }

            // Bar Qdrant when the plugin is missing: this shows a red alert and
            // reverts settings.vector_backend to 'standard' in place. Await it so
            // the dependent UI below syncs to the *effective* backend, not the
            // one the user briefly clicked.
            await _refreshQdrantPluginAvailability();

            // The hedge and pipelined mode stay on with the standard backend: _vectraWriteQueues in
            // src/features/vector-backend/standard.js serializes inserts per collection, so hedge
            // duplicates queue behind the primary instead of racing it, and a hedge helps less here
            // than on Qdrant.
            applyBackendHybridDefaults(settings.vector_backend);
            updateNativeHybridUI();
            log.lifecycle(`VectFox: Vector backend changed to ${settings.vector_backend}`);
            // Reset health cache so new backend gets properly initialized
            resetBackendHealth();
            // Refresh Cosine weight availability — backend switch may have
            // moved us into or out of the "no vector scoring" state.
            _refreshCosineWeightAvailability?.();
            // Same for Summarizer Injection — hidden on standard+no-plugin.
            _refreshSummarizerInjectionAvailability?.();
        });

    // Qdrant cloud toggle.
    //
    // Visibility and re-initialization are deliberately SEPARATE. This used to be one
    // handler ending in `.trigger('change')`, which meant simply rendering the settings
    // panel reset backend health, eagerly initialized the Qdrant backend, pushed config
    // to the Similharity plugin, and popped a success toast — on every page load, even
    // with the VectFox master switch off. Backend init is already lazy (getBackend →
    // initializeBackend), so nothing needs that eager call. Only a real user-driven
    // mode change should re-initialize.
    const applyQdrantModeVisibility = (useCloud) => {
        $('#VectFox_qdrant_local_settings').toggle(!useCloud);
        $('#VectFox_qdrant_cloud_settings').toggle(!!useCloud);
    };

    $('#VectFox_qdrant_use_cloud')
        .prop('checked', settings.qdrant_use_cloud || false)
        .on('change', async function() {
            settings.qdrant_use_cloud = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();

            applyQdrantModeVisibility(settings.qdrant_use_cloud);

            // Reset backend health to force re-initialization with new config
            log.lifecycle('VectFox: Qdrant mode changed, forcing re-initialization...');
            resetBackendHealth('qdrant');

            // Proactively reinitialize if Qdrant is the current backend
            if (settings.vector_backend === 'qdrant') {
                try {
                    const { initializeBackend } = await import('../vector-backend/index.js');
                    await initializeBackend('qdrant', settings, false);
                    log.lifecycle(`VectFox: Qdrant re-initialized in ${settings.qdrant_use_cloud ? 'cloud' : 'local'} mode.`);
                } catch (e) {
                    log.error('VectFox: Failed to reinitialize Qdrant:', e);
                    toastr.warning('Failed to reinitialize Qdrant: ' + e.message, 'VectFox');
                }
            }
        });

    // Initial state only — no health reset, no backend init, no toast.
    applyQdrantModeVisibility(settings.qdrant_use_cloud || false);

    // Qdrant settings
    $('#VectFox_qdrant_host')
        .val(settings.qdrant_host || '127.0.0.1')
        .on('input', function() {
            settings.qdrant_host = String($(this).val());
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    $('#VectFox_qdrant_port')
        .val(settings.qdrant_port || 6333)
        .on('input', function() {
            const value = parseInt($(this).val());
            settings.qdrant_port = isNaN(value) ? 6333 : value;
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    $('#VectFox_qdrant_url')
        .val(settings.qdrant_url || '')
        .on('input', function() {
            settings.qdrant_url = String($(this).val());
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Qdrant API key — stored in ST's secret_state under the custom slot
    // 'api_key_qdrant'. Client-side secret_state filters non-enum slots, so
    // whether a key is saved comes from the plugin's /qdrant/key-status
    // endpoint, asynchronously. No part of a key is shown.
    const updateQdrantKeyDisplay = async () => {
        try {
            const presence = await fetchQdrantApiKeyPresence();
            if (presence.set) {
                $('#VectFox_qdrant_api_key').attr('placeholder', 'Key saved');
            } else {
                $('#VectFox_qdrant_api_key').attr('placeholder', 'Your Qdrant Cloud API key');
            }
        } catch (err) {
            log.warn('VectFox: Qdrant API key presence check failed:', err);
            $('#VectFox_qdrant_api_key').attr('placeholder', 'Your Qdrant Cloud API key (presence check unavailable)');
        }
    };
    updateQdrantKeyDisplay();
    $(document).on(QDRANT_KEY_BOX.changedEvent, updateQdrantKeyDisplay);
    wireKeyBox('#VectFox_qdrant_api_key', QDRANT_KEY_BOX);

    // Qdrant multitenancy toggle
    $('#VectFox_qdrant_multitenancy')
        .prop('checked', settings.qdrant_multitenancy || false)
        .on('change', function() {
            settings.qdrant_multitenancy = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Show Qdrant settings if backend is qdrant
    if (settings.vector_backend === 'qdrant') {
        $('#VectFox_qdrant_settings').show();
    }

    // On initial load: disable the Qdrant option when the plugin is absent and,
    // if the saved backend was Qdrant, revert to Standard (with a red alert).
    // When it reverts, re-sync the backend-dependent UI to Standard.
    _refreshQdrantPluginAvailability().then((reverted) => {
        if (reverted) {
            applyBackendHybridDefaults('standard');
            updateNativeHybridUI();
            resetBackendHealth();
            _refreshCosineWeightAvailability?.();
            _refreshSummarizerInjectionAvailability?.();
        }
    });

    // "Skip Already-Visible Events" (legacy key name: deduplication_depth).
    // Default 0 = filter disabled. See settings comment in index.js — the assumption
    // that the LLM sees the last N messages in raw form is usually wrong (~3-6 in
    // practice), so this is opt-in only.
    bindNumberSetting(settings, { id: 'VectFox_deduplication_depth', key: 'deduplication_depth', initial: settings.deduplication_depth ?? 0, isInteger: true });

    // EventBase Dedup Window Gap — temporal proximity threshold for the
    // dedup gate in eventbase-retrieval.js. See settings comment in index.js.
    // 0 = temporal dedup fully disabled.
    bindNumberSetting(settings, { id: 'VectFox_eventbase_dedup_window_gap', key: 'eventbase_dedup_window_gap', initial: settings.eventbase_dedup_window_gap ?? 10, isInteger: true });

    // EventBase Anchor Boost — flat additive bonus on keyword-anchored events.
    // See settings comment in index.js and the boost code in
    // eventbase-retrieval.js (around the `_finalScore` formula).
    bindNumberSetting(settings, { id: 'VectFox_eventbase_anchor_boost', key: 'eventbase_anchor_boost', initial: settings.eventbase_anchor_boost ?? 0.20 });

    // Keyword scoring method (bm25 = A1 fast re-rank; hybrid = A2 client-side hybrid fusion, ANN-bound ≤100)
    $('#VectFox_keyword_scoring_method')
        .val(settings.keyword_scoring_method || 'hybrid')
        .on('change', function() {
            settings.keyword_scoring_method = String($(this).val());
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
            log.lifecycle(`VectFox: Keyword scoring method changed to ${settings.keyword_scoring_method}`);
            updateNativeHybridUI();
        });

    // Hybrid keyword level
    $('#VectFox_hybrid_keyword_level')
        .val(settings.hybrid_keyword_level || 'balance')
        .on('change', function() {
            settings.hybrid_keyword_level = String($(this).val());
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
            log.lifecycle(`VectFox: Hybrid keyword level changed to ${settings.hybrid_keyword_level}`);
        });

    // BM25 k1 parameter
    bindNumberSetting(settings, { id: 'VectFox_bm25_k1', key: 'bm25_k1', initial: settings.bm25_k1 || 1.5 });

    // BM25 b parameter
    bindNumberSetting(settings, { id: 'VectFox_bm25_b', key: 'bm25_b', initial: settings.bm25_b || 0.75 });

    // BM25 corpus-wide IDF, read by hybrid-search.js and vector-api.js
    $('#VectFox_bm25_use_corpus_idf')
        .prop('checked', settings.bm25_use_corpus_idf === true)
        .on('change', function() {
            settings.bm25_use_corpus_idf = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // ========== Hybrid Search Settings ==========

    // Fusion method selector
    $('#VectFox_hybrid_fusion_method')
        .val(settings.hybrid_fusion_method || 'rrf')
        .on('change', function() {
            settings.hybrid_fusion_method = String($(this).val());
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
            // Show weights only for weighted method, RRF settings for RRF
            const isWeighted = settings.hybrid_fusion_method === 'weighted';
            $('#VectFox_hybrid_weights').toggle(isWeighted);
            $('#VectFox_hybrid_rrf_settings').toggle(!isWeighted);
            log.lifecycle(`VectFox: Hybrid fusion method changed to ${settings.hybrid_fusion_method}`);
        });
    // Initialize visibility based on current method
    const isWeightedMethod = (settings.hybrid_fusion_method || 'rrf') === 'weighted';
    $('#VectFox_hybrid_weights').toggle(isWeightedMethod);
    $('#VectFox_hybrid_rrf_settings').toggle(!isWeightedMethod);

    // Vector weight slider
    bindNumberSetting(settings, { id: 'VectFox_hybrid_vector_weight', key: 'hybrid_vector_weight', initial: settings.hybrid_vector_weight ?? 0.5 });

    // Text weight slider
    bindNumberSetting(settings, { id: 'VectFox_hybrid_text_weight', key: 'hybrid_text_weight', initial: settings.hybrid_text_weight ?? 0.5 });

    // RRF K constant
    bindNumberSetting(settings, { id: 'VectFox_hybrid_rrf_k', key: 'hybrid_rrf_k', initial: settings.hybrid_rrf_k || 60, isInteger: true });

    // Initialize native-hybrid-dependent visibility
    updateNativeHybridUI();

    // Query depth (how many recent messages to include in search query)
    bindNumberSetting(settings, { id: 'VectFox_query_depth', key: 'query', initial: settings.query || 2, isInteger: true });

    // --- Memory passes (AutoSync page) ---
    // Where a pass starts and how much stays unread after it, as shares of the room. The watermark is held at least
    // MIN_THRESHOLD_GAP_PERCENT points under the threshold: a change that breaks it moves the watermark, at the box,
    // as compactionPercentsOf holds it at read time too.
    bindNumberSetting(settings, { id: 'VectFox_compaction_threshold_percent', key: 'compaction_threshold_percent', initial: settings.compaction_threshold_percent ?? 75, isInteger: true });
    bindNumberSetting(settings, { id: 'VectFox_compaction_watermark_percent', key: 'compaction_watermark_percent', initial: settings.compaction_watermark_percent ?? 35, isInteger: true });
    const _holdWatermarkUnderThreshold = () => {
        const { thresholdPercent, watermarkPercent } = compactionPercentsOf(settings);
        if (settings.compaction_watermark_percent === watermarkPercent) return;
        $('#VectFox_compaction_watermark_percent').val(watermarkPercent).trigger('input');
        log.verbose(`[Compaction] Watermark held at ${watermarkPercent}%, ${MIN_THRESHOLD_GAP_PERCENT} points under the ${thresholdPercent}% threshold`);
    };
    $('#VectFox_compaction_threshold_percent, #VectFox_compaction_watermark_percent').on('change', _holdWatermarkUnderThreshold);

    // --- Recap (AutoSync page) ---
    bindNumberSetting(settings, { id: 'VectFox_summarizer_injection_count', key: 'summarizer_injection_count', initial: settings.summarizer_injection_count ?? 15, isInteger: true });

    // Full event detail toggle (default ON — includes structured fields per event).
    $('#VectFox_summarizer_injection_full_detail')
        .prop('checked', settings.summarizer_injection_full_detail !== false)
        .on('change', function() {
            settings.summarizer_injection_full_detail = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Max injection size (characters). 0 = no cap.
    bindNumberSetting(settings, { id: 'VectFox_summarizer_injection_max_chars', key: 'summarizer_injection_max_chars', initial: settings.summarizer_injection_max_chars ?? 10000, isInteger: true });

    // Per-turn token-saved readout, fed by window.VectFox_LastGhost (set inside applyGhosting on every generation).
    // Refreshed on init and after each AI reply / swipe via the event subscriptions below.
    const _messageCount = count => (count === 1 ? '1 message' : `${count.toLocaleString()} messages`);
    const _refreshGhostReadout = () => {
        const $el = $('#VectFox_eventbase_ghost_readout .vfx-notice-text');
        if ($el.length === 0) return;
        if (!isVectFoxEnabled(settings)) {
            $el.text('Ghosting is off while VectFox is off.');
            return;
        }
        const g = window.VectFox_LastGhost;
        if (!g || typeof g.takenOutCount !== 'number') {
            $el.text('Last turn: no reply yet.');
            return;
        }
        if (g.takenOutCount === 0) {
            $el.text('Last turn: nothing taken out, as no pass has committed a message that is still in the prompt.');
        } else {
            $el.html(`Last turn: <strong>${_messageCount(g.takenOutCount)}</strong> taken out, about <strong>${g.approxTokens.toLocaleString()} tokens</strong> (${g.charsRemoved.toLocaleString()} characters) saved.`);
        }
    };

    // Refresh the readout after each generation completes (reply + swipe regenerate).
    eventSource.on(event_types.MESSAGE_RECEIVED, _refreshGhostReadout);
    eventSource.on(event_types.MESSAGE_SWIPED, _refreshGhostReadout);
    _refreshGhostReadout();

    // Hide the Recap and Ghosting cards on Standard without the plugin:
    // listChunks returns no metadata there, so there are no events to show. Mirror of
    // _refreshCosineWeightAvailability; also called on vector-backend change.
    _refreshSummarizerInjectionAvailability = async function() {
        const $cards = $('#VectFox_summarizer_injection_group, #VectFox_eventbase_ghost_group');
        if ($cards.length === 0) return;
        const backend = settings.vector_backend || 'standard';
        const pluginUp = await checkPluginAvailable();
        $cards.toggle(!(backend === 'standard' && !pluginUp));
    };

    _refreshSummarizerInjectionAvailability();

    // --- Rolling summary (ChatHistory page) ---
    $('#VectFox_rolling_summary_prompt')
        .val(settings.rolling_summary_prompt ?? DEFAULT_ROLLING_SUMMARY_PROMPT)
        .on('input', function() {
            settings.rolling_summary_prompt = String($(this).val());
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });
    $('#VectFox_rolling_summary_prompt_reset').on('click', () => {
        $('#VectFox_rolling_summary_prompt').val(DEFAULT_ROLLING_SUMMARY_PROMPT).trigger('input');
    });
    bindNumberSetting(settings, { id: 'VectFox_rolling_summary_words', key: 'rolling_summary_words', initial: settings.rolling_summary_words ?? 200, isInteger: true });
    bindNumberSetting(settings, { id: 'VectFox_rolling_summary_response_length', key: 'rolling_summary_response_length', initial: settings.rolling_summary_response_length ?? 0, isInteger: true });
    bindNumberSetting(settings, { id: 'VectFox_rolling_summary_messages_per_call', key: 'rolling_summary_messages_per_call', initial: settings.rolling_summary_messages_per_call ?? 40, isInteger: true });
    $('#VectFox_rolling_summary_template')
        .val(settings.rolling_summary_template ?? '[Summary: {{summary}}]')
        .on('input', function() {
            settings.rolling_summary_template = String($(this).val());
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });
    $('#VectFox_rolling_summary_rebuild').on('click', async () => {
        const { collection } = collectionInUse(extension_settings.vectfox);
        if (!collection) {
            toastr.info('This chat has no collection in use, so there is no summary to rebuild.', 'VectFox');
            return;
        }
        try {
            const result = await rebuildSummary(extension_settings.vectfox, collection);
            if (result.isRebuilt) toastr.success('The rolling summary was written again.', 'VectFox');
            else if (result.reason === 'no-record') toastr.info('No pass has run in this chat yet, so there is no summary to rebuild.', 'VectFox');
            else toastr.error('The summary could not be rebuilt, so the previous one stays.', 'VectFox');
        } catch (error) {
            log.error('VectFox: rebuilding the rolling summary failed:', error);
            toastr.error(error?.message || String(error), 'VectFox');
        }
    });

    // Auto-sync popup toggle
    $('#VectFox_autosync_popup')
        .prop('checked', settings.eventbase_autosync_popup !== false)
        .on('change', function() {
            settings.eventbase_autosync_popup = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Auto-sync progress modal toggle (default: hidden)
    $('#VectFox_autosync_show_progress_modal')
        .prop('checked', settings.autosync_show_progress_modal === true)
        .on('change', function() {
            settings.autosync_show_progress_modal = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Per-turn retrieval budget. Clamped through the same resolver the retrieval
    // path uses, so the field can never accept a value the budget won't honor.
    $('#VectFox_retrieval_timeout_ms')
        .val(resolveRetrievalTimeoutMs(settings))
        .on('change input', function() {
            settings.retrieval_timeout_ms = resolveRetrievalTimeoutMs({ retrieval_timeout_ms: $(this).val() });
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Search memory on each reply: off, the reply step searches nothing and sends no memory block (eventbase-reply.js).
    $('#VectFox_should_search_eventbase_on_reply')
        .prop('checked', settings.should_search_eventbase_on_reply !== false)
        .on('change', function() {
            settings.should_search_eventbase_on_reply = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Retrieval popups
    $('#VectFox_retrieval_popup_on_start')
        .prop('checked', settings.retrieval_popup_on_start || false)
        .on('change', function() {
            settings.retrieval_popup_on_start = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    $('#VectFox_retrieval_popup_on_result')
        .prop('checked', settings.retrieval_popup_on_result || false)
        .on('change', function() {
            settings.retrieval_popup_on_result = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // LoreBase books and tester, and Entity-Lore's card (WorldInfo page): drawn for the open chat, again on each chat change
    // and as the page opens.
    bindLoreBaseBooksCard(settings);
    refreshLoreBaseBooks();
    eventSource.on(event_types.CHAT_CHANGED, refreshLoreBaseBooks);
    bindLoreBaseTester(settings);
    refreshLoreBaseTester();
    eventSource.on(event_types.CHAT_CHANGED, refreshLoreBaseTester);
    bindEntityLoreCard(settings);
    eventSource.on(event_types.CHAT_CHANGED, refreshEntityLoreCard);
    // LoreBase's Entries at once: how many entries' keys are written at once, read by each call as it starts.
    bindNumberSetting(settings, { id: 'VectFox_lorebase_key_calls_at_once', key: 'lorebase_key_calls_at_once', initial: keyCallsAtOnceOf(settings.lorebase_key_calls_at_once), isInteger: true });

    // LoreBase model (WorldInfo page). Its Provider and Profile dropdowns are wired with every consumer's (connection-rows.js).
    $('#VectFox_lorebase_model')
        .val(settings.lorebase_model)
        .on('input change', function() {
            settings.lorebase_model = String($(this).val()).trim();
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // LoreBase's Pick timeout: how long the pick's model call may take on either choice, read by each reply as it starts.
    bindNumberSetting(settings, {
        id: 'VectFox_lorebase_pick_timeout_seconds', key: 'lorebase_pick_timeout_seconds',
        initial: pickTimeoutSecondsOf(settings.lorebase_pick_timeout_seconds), isInteger: true,
    });

    // LoreBase's Accuracy, and the Pick limit and Lore budget each choice starts from.
    bindLoreBaseAccuracy(settings);
    // The model card's setup notice and Vectors line, drawn again as its controls change and as the page opens.
    bindLoreBaseModelCard(settings);

    // CJK tokenizer mode selector
    $('#VectFox_cjk_tokenizer_mode')
        .val(settings.cjk_tokenizer_mode || CJK_TOKENIZER_MODES.intl)
        .on('change', async function() {
            const mode = String($(this).val());
            settings.cjk_tokenizer_mode = mode;
            setCjkTokenizerMode(mode);
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();

            if (mode === CJK_TOKENIZER_MODES.jieba) {
                const ok = await ensureJiebaTokenizerLoaded();
                if (!ok) {
                    toastr.warning('Simplified Chinese Jieba tokenizer failed to load. Falling back to Intl.Segmenter.', 'VectFox CJK');
                }
            }

            if (mode === CJK_TOKENIZER_MODES.jieba_tw) {
                log.lifecycle('VectFox CJK: loading the Traditional Chinese dictionary (about 2–5 MB).');
                const ok = await ensureJiebaTwLoaded();
                if (ok) {
                    log.lifecycle('VectFox CJK: Traditional Chinese Jieba tokenizer ready.');
                } else {
                    toastr.warning('Traditional Chinese Jieba tokenizer failed to load. Falling back to Intl.Segmenter.', 'VectFox CJK');
                }
            }
        });

    // Chat auto-sync UI also follows the same events: collection list changes
    // (e.g. chat just got vectorized) and chat-changed shift the state.
    const _refreshAutoSync = () => refreshAutoSyncCheckbox(extension_settings.vectfox);
    document.addEventListener('vectfox:collections-updated', _refreshAutoSync);
    // Links imported in the Database Browser change what this line reports.
    document.addEventListener('vectfox:collections-updated', () => {
        if ($('#VectFox_story_arc_link_status').is(':visible')) refreshStoryLinkStatus(extension_settings.vectfox);
    });

    document.addEventListener('vectfox:eventbase-synced', _refreshAutoSync);

    // Injection position (where every VectFox block goes in the prompt)
    $('#VectFox_injection_position')
        .val(settings.position)
        .on('change', function() {
            const value = parseInt($(this).val());
            settings.position = value;
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
            // Show/hide depth slider based on position
            $('#VectFox_injection_depth_row').toggle(value === 1);
        });
    // Initialize depth row visibility
    $('#VectFox_injection_depth_row').toggle(settings.position === 1);

    // Injection depth (for in-chat position)
    bindNumberSetting(settings, { id: 'VectFox_injection_depth', key: 'depth', initial: settings.depth ?? 2, isInteger: true });

    // RAG page: the context prompt and the XML tag
    $('#VectFox_rag_context')
        .val(settings.rag_context || '')
        .on('input', function() {
            settings.rag_context = $(this).val();
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    $('#VectFox_rag_xml_tag')
        .val(settings.rag_xml_tag || '')
        .on('input', function() {
            // Sanitize: only allow alphanumeric, underscore, hyphen
            const sanitized = $(this).val().replace(/[^a-zA-Z0-9_-]/g, '');
            $(this).val(sanitized);
            settings.rag_xml_tag = sanitized;
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Provider-specific settings

    // ElectronHub model
    $('#VectFox_electronhub_model')
        .val(settings.electronhub_model)
        .on('change', function() {
            settings.electronhub_model = String($(this).val());
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Ollama alternative endpoint
    $('#VectFox_ollama_use_alt_endpoint')
        .prop('checked', settings.embedding_ollama_url_override)
        .on('input', function() {
            settings.embedding_ollama_url_override = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
            $('#VectFox_ollama_alt_endpoint_row').toggle(settings.embedding_ollama_url_override);
        });
    $('#VectFox_ollama_alt_endpoint_row').toggle(!!settings.embedding_ollama_url_override);

    $('#VectFox_ollama_alt_endpoint_url')
        .val(settings.embedding_ollama_url)
        .on('input', function() {
            settings.embedding_ollama_url = String($(this).val());
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // No Ollama API key input: SillyTavern sends no auth header to Ollama (see
    // the Ollama note in src/shared/api-keys.js).

    // vLLM alternative endpoint
    $('#VectFox_vllm_use_alt_endpoint')
        .prop('checked', settings.embedding_vllm_url_override)
        .on('input', function() {
            settings.embedding_vllm_url_override = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
            $('#VectFox_vllm_alt_endpoint_row').toggle(settings.embedding_vllm_url_override);
        });
    $('#VectFox_vllm_alt_endpoint_row').toggle(!!settings.embedding_vllm_url_override);

    $('#VectFox_vllm_alt_endpoint_url')
        .val(settings.embedding_vllm_url)
        .on('input', function() {
            settings.embedding_vllm_url = String($(this).val());
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Ollama model
    $('#VectFox_ollama_model')
        .val(settings.embedding_ollama_model)
        .on('input', function() {
            settings.embedding_ollama_model = String($(this).val());
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    $('#VectFox_ollama_keep')
        .prop('checked', settings.ollama_keep)
        .on('input', function() {
            settings.ollama_keep = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Serial / pipelined toggle. Checkbox CHECKED == disable_pipeline == serial.
    // Default to unchecked when the setting is unset (matches the read-site
    // semantics in eventbase-workflow.js: `... === true` means only explicit
    // true is serial). Fresh installs get pipelined mode (the new default).
    $('#VectFox_eventbase_disable_pipeline')
        .prop('checked', settings.eventbase_disable_pipeline ?? false)
        .on('change', function() {
            settings.eventbase_disable_pipeline = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Hedge toggle — boolean UI maps to a millisecond threshold so power users can tune
    // via devtools without code changes. Checked → 15000ms (vetted default). Unchecked → 0
    // (off). The hedge itself is callWithHedge() in src/features/vector-backend/vector-api.js; the
    // gating in insertVectorItems skips local providers regardless of this checkbox. Design:
    // InternalProject/Vectfox/plans/executed/embedding-resilience-hedge-and-diagnostics.md §6.
    const HEDGE_DEFAULT_THRESHOLD_MS = 15000;
    $('#VectFox_vector_hedge_enabled')
        .prop('checked', (Number(settings.vector_hedge_after_ms) || 0) > 0)
        .on('change', function() {
            settings.vector_hedge_after_ms = $(this).prop('checked') ? HEDGE_DEFAULT_THRESHOLD_MS : 0;
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // EventBase native rerank toggle (A3 / Qdrant only).
    $('#VectFox_eventbase_native_rerank')
        .prop('checked', !!settings.eventbase_native_rerank)
        .on('change', function() {
            settings.eventbase_native_rerank = $(this).prop('checked');
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });



    // ── EventBase settings ──────────────────────────────────────────────────

    // Helper: normalize re-rank weights to sum = 1.0
    const _normalizeRerankWeights = () => {
        const keys = ['rerank_w_cosine', 'rerank_w_importance', 'rerank_w_persist', 'rerank_w_recency'];
        const values = keys.map(k => parseFloat(settings[`eventbase_${k}`]) || 0);
        const total = values.reduce((a, b) => a + b, 0);
        if (total === 0) return;
        keys.forEach((k, i) => {
            settings[`eventbase_${k}`] = Math.round((values[i] / total) * 1000) / 1000;
            $(`#VectFox_eventbase_${k}`).val(settings[`eventbase_${k}`]);
        });
    };

    // window_size / window_overlap are bound in the Vectorize Content panel
    // (src/features/eventbase/content-vectorizer.js).
    bindNumberSetting(settings, { id: 'VectFox_eventbase_min_importance_store', key: 'eventbase_min_importance_store', initial: settings.eventbase_min_importance_store ?? 3, isInteger: true });
    bindNumberSetting(settings, { id: 'VectFox_eventbase_max_events_per_window', key: 'eventbase_max_events_per_window', initial: settings.eventbase_max_events_per_window ?? 3, isInteger: true });
    bindNumberSetting(settings, { id: 'VectFox_eventbase_temperature', key: 'eventbase_temperature', initial: settings.eventbase_temperature ?? 0.2 });
    bindNumberSetting(settings, { id: 'VectFox_eventbase_max_tokens', key: 'eventbase_max_tokens', initial: settings.eventbase_max_tokens ?? 2048, isInteger: true });
    bindNumberSetting(settings, { id: 'VectFox_eventbase_timeout_ms', key: 'eventbase_timeout_ms', initial: settings.eventbase_timeout_ms ?? 60000, isInteger: true });
    bindNumberSetting(settings, { id: 'VectFox_eventbase_retrieval_top_k', key: 'eventbase_retrieval_top_k', initial: settings.eventbase_retrieval_top_k ?? 10, isInteger: true });
    bindNumberSetting(settings, { id: 'VectFox_eventbase_retrieval_min_importance', key: 'eventbase_retrieval_min_importance', initial: settings.eventbase_retrieval_min_importance ?? 1, isInteger: true });
    bindNumberSetting(settings, { id: 'VectFox_eventbase_score_threshold', key: 'eventbase_score_threshold', initial: settings.eventbase_score_threshold ?? 0 });

    $('#VectFox_eventbase_injection_format')
        .val(settings.eventbase_injection_format || 'densetext')
        .on('change', function() {
            settings.eventbase_injection_format = String($(this).val() || 'densetext').toLowerCase();
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Re-rank weights: saved on leaving the box, then all four rescaled to add up to 1.
    ['rerank_w_cosine', 'rerank_w_importance', 'rerank_w_persist', 'rerank_w_recency'].forEach(k => {
        $(`#VectFox_eventbase_${k}`)
            .val(settings[`eventbase_${k}`] ?? '')
            .on('change', function() {
                const v = parseFloat($(this).val());
                if (!isNaN(v) && v >= 0) {
                    settings[`eventbase_${k}`] = v;
                    _normalizeRerankWeights();
                    Object.assign(extension_settings.vectfox, settings);
                    saveSettingsDebounced();
                }
            });
    });

    // Grey out the Cosine weight input when vector scoring is unavailable
    // (Standard backend without the Similharity plugin always returns score=0
    // from the native /api/vector/query path — see StandardBackend.queryCollection in
    // src/features/vector-backend/standard.js).
    // The saved value is preserved so it takes effect again when the plugin
    // is installed or the user switches to a backend with real vector scores.
    // The retrieval pipeline coerces cosine→0 in the same condition so the
    // remaining 3 weights renormalize to a full 1.0 — see eventbase-retrieval.js.
    _refreshCosineWeightAvailability = async function() {
        const $input = $('#VectFox_eventbase_rerank_w_cosine');
        const $warn  = $('#VectFox_eventbase_cosine_plugin_warning');
        if ($input.length === 0) return;
        const backend = settings.vector_backend || 'standard';
        const pluginUp = await checkPluginAvailable();
        const inactive = backend === 'standard' && !pluginUp;
        $input.prop('disabled', inactive);
        $warn.toggle(inactive);
    };
    _refreshCosineWeightAvailability();

    $('#VectFox_eventbase_reset_weights').on('click', function() {
        settings.eventbase_rerank_w_cosine    = 0.55;
        settings.eventbase_rerank_w_importance = 0.20;
        settings.eventbase_rerank_w_persist   = 0.15;
        settings.eventbase_rerank_w_recency   = 0.10;
        ['rerank_w_cosine', 'rerank_w_importance', 'rerank_w_persist', 'rerank_w_recency'].forEach(k => {
            $(`#VectFox_eventbase_${k}`).val(settings[`eventbase_${k}`]);
        });
        Object.assign(extension_settings.vectfox, settings);
        saveSettingsDebounced();
        log.lifecycle('VectFox: re-rank weights reset to their defaults.');
    });

    // Custom extraction prompt textarea — pre-fill with default if nothing saved.
    // The "default" is now localized via CJK Tokenizer Mode (intl / jieba /
    // jieba_tw / tiny_segmenter / korean / others). When no custom prompt has
    // been saved, we show the localized built-in so the user sees the variant
    // that will actually be sent at extraction time.
    (async () => {
        const { getEventBaseExtractionPrompt } = await import('../eventbase/index.js');
        const saved = settings.eventbase_custom_prompt || '';
        const mode = settings.cjk_tokenizer_mode || 'intl';
        $('#VectFox_eventbase_custom_prompt').val(saved || getEventBaseExtractionPrompt(mode));
    })();

    $('#VectFox_eventbase_custom_prompt').on('input', function() {
        settings.eventbase_custom_prompt = $(this).val();
        Object.assign(extension_settings.vectfox, settings);
        saveSettingsDebounced();
    });

    // Reset prompt to built-in default for the current CJK Tokenizer Mode.
    $('#VectFox_eventbase_prompt_reset').on('click', async function() {
        const { getEventBaseExtractionPrompt } = await import('../eventbase/index.js');
        const mode = settings.cjk_tokenizer_mode || 'intl';
        settings.eventbase_custom_prompt = '';
        $('#VectFox_eventbase_custom_prompt').val(getEventBaseExtractionPrompt(mode));
        Object.assign(extension_settings.vectfox, settings);
        saveSettingsDebounced();
        log.lifecycle(`VectFox: extraction prompt reset to the ${mode} default.`);
    });

    // When the user changes CJK Tokenizer Mode AND has no custom prompt saved,
    // re-fill the textarea with the new mode's localized default so the
    // displayed text matches what extraction will actually use. If the user
    // has a custom prompt, leave it alone — they explicitly customized it.
    $('#VectFox_cjk_tokenizer_mode').on('change.eventbasePromptSync', async function() {
        if (settings.eventbase_custom_prompt && settings.eventbase_custom_prompt.trim()) return;
        const { getEventBaseExtractionPrompt } = await import('../eventbase/index.js');
        const mode = $(this).val() || 'intl';
        $('#VectFox_eventbase_custom_prompt').val(getEventBaseExtractionPrompt(mode));
    });

    // ── End EventBase settings ───────────────────────────────────────────────

    // OpenAI model
    $('#VectFox_openai_model')
        .val(settings.openai_model)
        .on('change', function() {
            settings.openai_model = String($(this).val());
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Cohere model
    $('#VectFox_cohere_model')
        .val(settings.cohere_model)
        .on('change', function() {
            settings.cohere_model = String($(this).val());
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // TogetherAI model
    $('#VectFox_togetherai_model')
        .val(settings.togetherai_model)
        .on('change', function() {
            settings.togetherai_model = String($(this).val());
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // vLLM model
    $('#VectFox_vllm_model')
        .val(settings.embedding_vllm_model)
        .on('input', function() {
            settings.embedding_vllm_model = String($(this).val());
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // vLLM API key (embedding input) — dual-write to SECRET_KEYS.CUSTOM
    // (chat-side proxy) + SECRET_KEYS.VLLM (embedding-side proxy). Same
    // pattern as the Summarize and AgentMode inputs above. One shared key,
    // both ST slots. See src/shared/api-keys.js header for the full rationale.
    const updateVllmKeyDisplay = () => {
        const savedKey = getCustomApiKey();
        if (savedKey) {
            $('#VectFox_vllm_api_key').attr('placeholder', 'Key saved');
        } else {
            $('#VectFox_vllm_api_key').attr('placeholder', 'Blank for a server that needs none');
        }
    };
    updateVllmKeyDisplay();
    $(document).on('vectfox:vllm-key-changed', updateVllmKeyDisplay);
    wireKeyBox('#VectFox_vllm_api_key', VLLM_KEY_BOX);

    // Google model
    $('#VectFox_google_model')
        .val(settings.google_model)
        .on('change', function() {
            settings.google_model = String($(this).val());
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // OpenRouter model
    $('#VectFox_openrouter_model')
        .val(settings.embedding_openrouter_model)
        .on('input', function() {
            settings.embedding_openrouter_model = String($(this).val());
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // "Choose" button — fetches OpenRouter model list, filters to embedding-likely models
    // Cached for the session to avoid re-fetching 600+ entries each click
    let _openrouterModelCache = null;
    $('#VectFox_openrouter_model_choose').on('click', async function() {
        const $btn = $(this);
        const $list = $('#VectFox_openrouter_model_list');
        const $input = $('#VectFox_openrouter_model');

        const originalHtml = $btn.html();
        $btn.prop('disabled', true).html('<i class="fa-solid fa-spinner fa-spin"></i> Loading…');

        try {
            if (!_openrouterModelCache) {
                // OpenRouter's /models endpoint is public — auth only personalizes
                // the response. getOpenRouterApiKey() returns a MASKED value
                // (see src/shared/api-keys.js docstring), which would 401 if sent as
                // Bearer. Fetch unauthenticated; the global model list is fine
                // for the picker UI.
                const headers = { 'Content-Type': 'application/json' };
                // Embedding models use output_modalities=embeddings — not in the standard list
                const [embResp, allResp] = await Promise.all([
                    fetch('https://openrouter.ai/api/v1/models?output_modalities=embeddings', { method: 'GET', headers }),
                    fetch('https://openrouter.ai/api/v1/models', { method: 'GET', headers }),
                ]);
                const toEntry = m => ({ id: m.id, label: m.name ? `${m.id} — ${m.name}` : m.id });
                const embModels = embResp.ok ? (await embResp.json()).data?.map(toEntry) || [] : [];
                const allModels = allResp.ok ? (await allResp.json()).data?.map(toEntry) || [] : [];
                _openrouterModelCache = { embeddings: embModels, all: [...embModels, ...allModels] };
            }

            const { embeddings, all } = _openrouterModelCache;

            const renderList = (items, showingAll) => {
                if (!items.length) {
                    toastr.warning('No models matched the filter.');
                    return;
                }
                items.sort((a, b) => a.id.localeCompare(b.id));
                const currentValue = String($input.val() || '').trim();
                const toggleLabel = showingAll ? '— Showing all models · click to filter to embedding-only —' : '— Showing embedding models · click to show all —';
                const options = [`<option value="__toggle__">${toggleLabel}</option>`, '<option value="">— Select a model —</option>']
                    .concat(items.map(m => {
                        const selected = m.id === currentValue ? ' selected' : '';
                        const safeId = $('<div>').text(m.id).html();
                        const safeLabel = $('<div>').text(m.label).html();
                        return `<option value="${safeId}"${selected}>${safeLabel}</option>`;
                    }));
                $list.html(options.join('')).data('showing-all', showingAll).show();
            };

            // Default to embedding-only; if zero matches, fall back to all
            if (embeddings.length > 0) {
                renderList(embeddings, false);
                log.lifecycle(`VectFox: loaded ${embeddings.length} embedding models (${all.length} in all).`);
            } else {
                renderList(all, true);
                log.lifecycle(`VectFox: no model is tagged for embedding, so the list shows all ${all.length}.`);
            }
        } catch (err) {
            log.error('[VectFox] OpenRouter model list fetch failed:', err);
            toastr.error(`Could not fetch model list: ${err?.message || err}`);
        } finally {
            $btn.prop('disabled', false).html(originalHtml);
        }
    });

    $('#VectFox_openrouter_model_list').on('change', function() {
        const $list = $(this);
        const value = String($list.val() || '').trim();

        // "__toggle__" pseudo-option toggles between embedding-only and all
        if (value === '__toggle__') {
            const showingAll = !!$list.data('showing-all');
            const cache = _openrouterModelCache || { embeddings: [], all: [] };
            const items = showingAll ? cache.embeddings : cache.all;
            items.sort((a, b) => a.id.localeCompare(b.id));
            const currentValue = String($('#VectFox_openrouter_model').val() || '').trim();
            const nextShowingAll = !showingAll;
            const toggleLabel = nextShowingAll ? '— Showing all models · click to filter to embedding-only —' : '— Showing embedding models · click to show all —';
            const options = [`<option value="__toggle__">${toggleLabel}</option>`, '<option value="">— Select a model —</option>']
                .concat(items.map(m => {
                    const selected = m.id === currentValue ? ' selected' : '';
                    const safeId = $('<div>').text(m.id).html();
                    const safeLabel = $('<div>').text(m.label).html();
                    return `<option value="${safeId}"${selected}>${safeLabel}</option>`;
                }));
            $list.html(options.join('')).data('showing-all', nextShowingAll);
            return;
        }

        if (!value) return;
        $('#VectFox_openrouter_model').val(value).trigger('input');
        $list.hide();
    });

    // OpenRouter API key (embedding input) — writes to SECRET_KEYS.OPENROUTER,
    // the shared slot used by ST's own Connection Profile and by VectFox's
    // Summarize + AgentMode inputs. See src/shared/api-keys.js for the rationale.
    const updateOpenRouterKeyDisplay = () => {
        const savedKey = getOpenRouterApiKey();
        if (savedKey) {
            $('#VectFox_openrouter_apikey').attr('placeholder', 'Key saved');
        } else {
            $('#VectFox_openrouter_apikey').attr('placeholder', 'Paste a key to save it');
        }
    };
    updateOpenRouterKeyDisplay();
    $(document).on('vectfox:openrouter-key-changed', () => {
        updateOpenRouterKeyDisplay();
        _openrouterModelCache = null; // a new key can see other models, so the model picker lists them again
    });
    wireKeyBox('#VectFox_openrouter_apikey', OPENROUTER_KEY_BOX);

    // Rate Limiting
    $('#VectFox_rate_limit_calls')
        .val(settings.rate_limit_calls || 0)
        .on('input', function() {
            const value = parseInt($(this).val());
            settings.rate_limit_calls = isNaN(value) ? 0 : value;
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    $('#VectFox_rate_limit_interval')
        .val(settings.rate_limit_interval || 60)
        .on('input', function() {
            const value = parseInt($(this).val());
            settings.rate_limit_interval = isNaN(value) ? 60 : value;
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    // Summarizer / Agent Mode (chat-completions) Rate Limiting — shared budget,
    // separate from the embedding limiter above. 0 = disabled.
    $('#VectFox_generation_rate_limit_calls')
        .val(settings.generation_rate_limit_calls || 0)
        .on('input', function() {
            const value = parseInt($(this).val());
            settings.generation_rate_limit_calls = isNaN(value) ? 0 : value;
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });

    $('#VectFox_generation_rate_limit_interval')
        .val(settings.generation_rate_limit_interval || 60)
        .on('input', function() {
            const value = parseInt($(this).val());
            settings.generation_rate_limit_interval = isNaN(value) ? 60 : value;
            Object.assign(extension_settings.vectfox, settings);
            saveSettingsDebounced();
        });


    // Insert batch size: items per embedding request (vector-api.js insertVectorItems)
    bindNumberSetting(settings, { id: 'VectFox_insert_batch_size', key: 'insert_batch_size', initial: settings.insert_batch_size || 50, isInteger: true });

    // Minimum chat length before injection starts
    bindNumberSetting(settings, { id: 'VectFox_min_chat_length', key: 'min_chat_length', initial: settings.min_chat_length ?? 0, isInteger: true });

    // The Provider dropdowns of the four LLM consumers and embedding, their profile rows and Test connection buttons.
    wireConnectionRows(settings, {
        onEmbeddingProviderChange: () => {
            log.lifecycle(`VectFox: Embedding provider changed to ${settings.embedding_provider}`);
            // A provider change may change what the backend can reach.
            resetBackendHealth();
        },
    });
}
