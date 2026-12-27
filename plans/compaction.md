# Plan: compaction-style memory

This plan changes how VectFox keeps a chat's memory up to date. Today auto-sync reads every turn and Ghosting
takes messages out of the prompt every turn. After this change, VectFox reads the chat only when the prompt gets
full, then takes everything it read out of the prompt at once and replaces it with a rolling summary and a recap of
the newest events. Between those passes, the start of the prompt stays exactly the same, so a provider's or
llama.cpp's prompt cache can reuse it.

- **Fork:** `Ablaze2742/VectFox`, branch `compaction`, which this plan was committed on.
- **Base:** upstream `KritBlade/VectFox` at `4caf7d6` (version 4.1.29, 18 Dec 2026). Every file, function and line
  reference below was checked against that commit.
- **Out of scope:** the Similharity server plugin. Nothing here changes it, so its version check stays as it is.

## How to work through this plan

1. Run `npm ci`, then `npm test` once before changing anything, so you know the baseline passes.
2. Work in the stages in [Order of work](#order-of-work), one or more commits each, and run `npm test` at the end of
   each stage.
3. `npm test` is more than vitest. It also runs ESLint, knip (no unused files or exports), jscpd (no new duplicated
   code against `.jscpd-baseline.json`), dependency-cruiser and three checks in `tools/`. The rules that matter most:
   - Only `src/sillytavern/` may import SillyTavern. Everything else imports the facade there.
     `getContext()` from `src/sillytavern/chat.js` already gives `saveChat`, so writing a message's `extra` needs no
     new SillyTavern import.
   - Features import each other only through their `index.js`, and never import `src/index.js` or `src/app/`.
     `src/shared/` never imports a feature. No import cycles.
   - Every exported name must be used somewhere. Pure logic goes in a `*-core.js` file, so it can be tested without
     SillyTavern, as the codebase already does.
4. Match the codebase's comment style: comments say what something is for and why, in plain sentences.
5. Where this plan leaves a detail open, choose the simplest thing that keeps the decisions below true, and note the
   choice in the commit message.

## Decisions

These were settled with the fork's owner. Don't change them without asking.

| # | Decision |
| --- | --- |
| D1 | Auto-sync, Summarizer Injection and Ghosting are always on while VectFox is on. Their switches go away. The VectFox master switch stays. |
| D2 | A pass runs only when the prompt is full enough. Fullness is measured with the events VectFox already uses for its "memory left out" warning (`GENERATE_AFTER_DATA`), on the prompt of the previous reply. |
| D3 | Fullness is the prompt's token count divided by SillyTavern's room for the prompt, which is Context Size minus Response length. A pass starts when that reaches the threshold setting, a percentage. |
| D4 | A pass reads the oldest unread messages until the unread messages left over fit in the **watermark**, a second percentage of the room. The latest exchange is always held back, as auto-sync's settle lag does today. The watermark replaces AutoSync → Auto-sync window. |
| D5 | Vectorize Content still runs whenever the user starts it, whatever the fullness. |
| D6 | The recap (today's Summarizer Injection block) is built only when a pass commits, and labels its lines with message numbers the way StoryArc does. |
| D7 | Ghosting keeps no read messages verbatim: "messages kept verbatim" is always 0, and the batches setting goes away. The World Info scan floor and the floor that keeps the outgoing turn both stay. |
| D8 | Each pass also updates a rolling summary, built into VectFox on the EventBase model's connection. It is made only from the previous summary and the messages this pass committed. Its settings copy SillyTavern's Summarize extension and sit on the ChatHistory page. Big passes, a chat's first pass included, run without asking. |
| D9 | Prompt layout, oldest to newest: the summary, then the recap (both changing only when a pass commits), then the unread messages, with the recalled events at their own depth among them. |
| D10 | The "memory left out" warning covers the new top block. |
| D11 | A pass runs in the background after the reply that crossed the threshold. A reply only waits for a pass when the user sends a message while one is still running. It then waits with no time limit, showing a notice with a Cancel button. |
| D12 | Recalled events stay capped by ChatHistory → Events per reply (`eventbase_retrieval_top_k`, default 10). |

## What the user sees

The prompt's chat history, oldest first:

```
[Summary: …]                          ← rolling summary          ┐ changes only when
- #412: … (recap lines, StoryArc      ← recap of newest events   ┘ a pass commits
  style)
unread message                        ┐
unread message                        │ messages after the last pass,
<recalled events>                     │ the recall block at Core → Position's depth
unread message                        │
latest exchange                       ┘
```

Everything else in the prompt (system prompt, character card, lorebook entries, Author's Note) stays as SillyTavern
builds it.

A chat's life:

1. It grows like any SillyTavern chat. VectFox reads nothing, and nothing is taken out.
2. A reply's prompt reaches the threshold. After that reply arrives, a pass starts in the background. It extracts
   events from the oldest unread messages, updates the summary, builds the recap, and commits.
3. From the next reply on, every message the pass committed is out of the prompt, and the summary and recap sit at the
   top. The prompt is now much smaller, and its start stays the same until the next pass.
4. Repeat.

## Terms

- **Room:** SillyTavern's room for the prompt. For Chat Completion, `oai_settings.openai_max_context −
  oai_settings.openai_max_tokens`. For Text Completion, `max_context − amount_gen`. `countsOf` in
  `src/features/eventbase/memory-cut-warning.js` already reads exactly these values. Move that reading into one
  helper and use it in both places.
- **Fullness:** the last reply prompt's token count divided by the room.
- **Threshold:** the setting "Start a pass at", a percentage of the room.
- **Watermark:** the setting "Unread messages kept after a pass", a percentage of the room.
- **Pass:** one automatic run that reads, summarizes, builds the recap and commits.
- **Pass record:** what a committed pass stores on the last chat message it committed, in `message.extra`.
- **Boundary:** the message holding the newest valid pass record. Ghosting takes out read messages up to and
  including it, and nothing after it.

## Design

### 1. Measuring fullness (D2, D3)

- Listen to `GENERATE_AFTER_DATA`, as `setMemoryCutWarning` does in `memory-cut-warning.js`, and skip dry runs.
- Count only replies: generations the reply step (`runEventBaseReplyStep` in `eventbase-reply.js`) handled as a
  reply, meaning not a quiet prompt, VectFox on, and a chat open. The event doesn't say the generation type, so have
  the reply step stamp a short-lived "this generation is a reply for chat X" mark, which the event handler takes and
  clears. Other extensions' own generations then never count.
- Count tokens as `countsOf` does. For Chat Completion, read `promptManager.tokenUsage` **at event time**, before any
  wait, because the next build replaces it (the existing comment explains why). For Text Completion, use
  `getTokenCountAsync(prompt)`.
- Keep `{ chatId, promptTokens, room, fullness }` for the open chat in module memory. It doesn't need to survive a
  reload: the next reply measures again.
- Put the pure parts in a new `src/features/eventbase/compaction-core.js`: the room from the settings, fullness, and
  the "should a pass start" decision. Test them in a new `tests/compaction-core.test.js`.

### 2. When a pass starts (D2, D11)

- Keep the existing trigger wiring: `src/index.js` → debounced `onChatEvent` → `runAutoSync` → `synchronizeChat` in
  `eventbase-chat-sync.js`. `synchronizeChat` starts a pass only when all of these hold:
  - the last measured fullness, for this chat, is at or above the threshold
  - the trigger is `MESSAGE_RECEIVED`, so the reply that crossed the threshold is in
  - the pass would read at least one full window (see [3](#3-what-a-pass-reads-d4))
- Keep one run at a time (`autoSyncRunGoingOn`). Keep the existing behaviour of stopping when the chat changes during
  a run.
- **Thrashing guard.** If a pass has committed, but the next reply's prompt is still at or above the threshold and
  the watermark leaves less than one window to read, the parts VectFox doesn't manage are too big by themselves
  (system prompt, lorebook entries, its own blocks). Start no pass. Show one notice per chat saying so, with the
  measured percentages, and suggest raising Context Size or the threshold.
- Watermark and threshold validation: the settings panel keeps the watermark at least 10 points below the threshold.
  At runtime, clamp the same way.

### 3. What a pass reads (D4)

- **Settle lag.** The held-back tail is always the latest exchange, 2 messages. Today `getCommitBoundary` in
  `eventbase-workflow.js` holds back one auto-sync window (`getAutoSyncWindowSize` = Auto-sync window × 2). Change it
  to a fixed 2, because the Auto-sync window setting is retired.
- **Window size.** Passes use Vectorize Content's **Window size** (`eventbase_window_size`, default 2) with overlap 0,
  instead of `getAutoSyncWindowSize`. Remove `getAutoSyncWindowSize`, or keep it as a one-line alias if that keeps the
  marker code simpler. Either way the auto-sync marker logic (`stampAutoSyncMarker`, `capAutoSyncMarker`,
  `autoSyncFirstWindowStart`) must keep its contract. Read `Doc/technical/auto-sync.md`, "Where auto-sync starts",
  and TEST 014 and TEST 015 in `tests/Eventbase-test.spec.js` before touching it.
- **Watermark range.** Walk the chat's story messages (`storyMessages()`) from the newest backwards, from just before
  the held-back exchange down to the boundary. Add up each unread message's tokens, using the same tokenizer as the
  measurement. The messages that fit in `watermark × room`, together with the held-back exchange, are the tail. The
  pass ends at the message just before the tail (`passEnd`). Put this calculation in `compaction-core.js`, with the
  token counts handed in so it stays pure.
- **Running it.** Call `runEventBaseIngestion` as auto-sync does today (`isAutoSync: true`, the collection in use,
  the popup rules), adding a new parameter that ends the run at `passEnd`. Windows end at the window that holds
  `passEnd` (`windowsInStretch`), and never beyond the settle lag (`chatWindowsOf`'s boundary). The auto-sync
  quick-exit (`isLastWindowExtracted`) must check the last window up to `passEnd`, not up to the commit boundary.
- StoryArc linking needs nothing new: ingestion already links new events in the background when StoryArc mode is on.

### 4. Committing a pass (D6, D8)

When ingestion returns and wasn't stopped:

1. **New boundary.** The newest message `b` such that every story message after the old boundary, up to and including
   `b`, is read in the collection in use (`messageReadCheckOf`, mapped through `openChatStoryOrder`). A window that
   failed stops the boundary before it, so unread messages are never taken out. If `b` hasn't moved, commit nothing
   and keep today's `notifyUnfinishedWindows` notice.
2. **Summary**, see [6](#6-the-rolling-summary-d8). A failed summary doesn't stop the commit.
3. **Recap.** Build it once with `buildSummarizerInjection` from `summarizer-injection.js`, now with message-number
   labels (see [7](#7-the-recap-d6)).
4. **Record.** Write the pass record onto the chat message at `b`'s chat index (`getContext().chat[i].extra`), then
   `await getContext().saveChat()`.
5. **Refresh.** Drop ghosting's cached read set (`loadMessagesReadForGhosting` loads it once per page load), so the
   next reply sees the new reads.

The commit must be all or nothing. Nothing a reply reads (boundary, summary, recap) changes until step 4 has saved.
A stopped or cancelled pass writes no record. The windows it already read are skipped by the next pass, which then
commits them.

A successful **manual** Vectorize Content run that reaches past the boundary commits the same way (D5). A run that
reads a stretch again (`isReadingAgain`) rebuilds only the recap in the newest record, because its events changed. It
leaves the summary alone.

### 5. The pass record

Stored as `message.extra.vectfox_pass`:

```js
{
  version: 1,
  registryKey,       // the collection in use when the pass committed
  summary,           // the rolling summary, through `summaryThrough`
  summaryThrough,    // source hash of the last message the summary covers, or null before the first summary
  recap,             // the recap block's text, built at this commit
  committedAt,       // ISO time
  messagesCommitted, // how many messages this pass committed, for the status line
}
```

- **Finding it.** The valid record nearest the end of the chat, scanning backwards. Do this once per reply step.
- **Valid** means the collection in use is the record's `registryKey`, or the collection in use has read the record's
  message. The second case is a branch whose collection was forked from its parent's (`eventbase-fork.js` copies the
  shared messages' events, so they read as read). Put this check in `compaction-core.js`.
- **Rollback is automatic.** Deleting messages moves or removes the record with its message, and the previous record
  takes over, the same way SillyTavern's Summarize extension keeps `extra.memory` on messages. A branch copies the
  records up to its split point.
- **Edits.** A message edited after it was read no longer reads as read (its hash changed), so Ghosting keeps it, as
  today. The summary doesn't change; the Rebuild summary button exists for that.
- A record is never on the latest exchange, because of the settle lag, so swipes and regenerations never touch one.

### 6. The rolling summary (D8)

- **New files.** `src/features/eventbase/rolling-summary-core.js` (pure: fill the prompt, split messages into calls)
  and `rolling-summary.js` (the calls).
- **Input.** The record's previous `summary` and the story messages after `summaryThrough`, up to the new boundary.
  Write them as the extraction windows write messages (speaker names, Text Cleaning applied). Reuse that code rather
  than copying it, or jscpd will fail.
- **Chunks.** At most "Messages per call" messages each. Each call returns the new summary, which the next call uses
  as its base. A chat's first pass can cover hundreds of messages, so it makes many calls. Show their progress the
  way the pass shows its windows.
- **The call.** Send it on the EventBase model's connection, through the same call queue as extraction
  (`extractionCallQueue` in `eventbase-extractor.js`), so it never runs beside an extraction call on a server that
  takes one request at a time. Export one new function from `eventbase-extractor.js` that sends a prompt with a given
  response length on the chosen provider. It wraps `_callOfChosenProvider` and leaves out the extraction-specific
  parsing. Strip reasoning as extraction does. The response length is the Response length setting below, or the
  EventBase model's Max output tokens (`eventbase_max_tokens`) when that's 0.
- **Language.** The prompt asks for the summary in the language the messages are written in, as EventBase's events are.
- **Failure.** Keep the previous summary and `summaryThrough`. The next pass summarizes from there, so nothing is
  lost. Show one notice per chat until a summary succeeds.
- **Rebuild summary button,** on the ChatHistory card. It rebuilds from the chat's first message up to the boundary,
  in chunks, and writes the result into the newest record.

Settings, on a new ChatHistory card called "Rolling summary". The defaults copy SillyTavern's Summarize extension
(`public/scripts/extensions/memory/index.js`) where it has one:

| Key | Label | Default | Range |
| --- | --- | --- | --- |
| `rolling_summary_prompt` | Prompt | see below | text, with Reset to default |
| `rolling_summary_words` | Target summary length (words) | 200 | 25–1000, step 25 |
| `rolling_summary_response_length` | Response length (tokens), 0 = the EventBase model's Max output tokens | 0 | 0–4096, step 16 |
| `rolling_summary_messages_per_call` | Messages per call | 40 | 1–250 |
| `rolling_summary_template` | Injection template | `[Summary: {{summary}}]` | text |

Default prompt. `{{words}}`, `{{summary}}` and `{{messages}}` are filled in. With no previous summary, `{{summary}}`
is "(none yet)".

```
Below is the story's summary so far, then the messages that come after it. Write an updated summary of the whole
story: keep what still matters from the summary, add the important facts and events from the messages, and drop
details that no longer matter. Write it in the language the messages are written in. Limit it to {{words}} words or
less. Write only the summary.

<summary>
{{summary}}
</summary>

<messages>
{{messages}}
</messages>
```

### 7. The recap (D6)

- `_format` in `summarizer-injection.js` currently labels lines "(latest turn)" and "(N turns ago)". Those count event
  windows, so between passes they would mislabel the many unread turns that follow. Label each line the way StoryArc
  does instead: `formatLabelledStoryLine(event, storyLinePosition(event))` from `eventbase-injection.js`, giving
  `- #412: …`, under a header that includes StoryArc's `STORY_LINE_NOTE` (export it rather than copying it). Keep Full
  event detail's detail lines under each line.
- Events to inject, Max size and Full event detail keep working, and apply from the next commit.
- Each reply uses the record's stored `recap`. The per-reply "Summarizer read" timed run in `runEventBaseReplyStep`
  goes away.
- The Action page's Summarizer preview (`action-page.js`) shows the stored block, and says which message's pass built
  it.

### 8. Ghosting (D7)

In `applyGhosting` (`summarizer-injection.js`):

- `keepRecent` is always 0, so `keepFloor = max(1, worldInfoScanFloor())`. Keep the floor of 1 and the World Info
  floor, with their comments.
- Remove the batch snapping (`eventbase_ghost_batch_size`). A pass is already one big batch.
- New limit: take out nothing after the boundary. Map the record message's chat index to its prompt index with
  `chatIndicesOfPrompt`, and cap `cutoff` there. A message read after the boundary (by a pass still running, or a
  manual run) stays until a commit moves the boundary.
- With no valid record, take out nothing.
- The kinds of message that stay where they are today (a summary a message source answers for, an unread message, a
  message that copies none of the chat's) stay the same.
- `isGhostingOn` becomes "VectFox is on and there is a valid record".

### 9. Prompt layout (D9, D10)

- **Top block.** Keep the Summarizer tag (`SUMMARIZER_PROMPT_TAG`) for the top block, so the "memory left out"
  warning already covers it. Rename its name in `BLOCKS` (`memory-cut-warning.js`) to "the summary and recap block".
- **Its text:** the summary in the template, a blank line, then the recap. Either part may be empty; with both empty,
  clear the block.
- **Its place:** `extension_prompt_types.IN_CHAT` at a depth equal to the number of messages left in the interceptor's
  chat array after Ghosting. Set it after `applyGhosting`. SillyTavern puts an in-chat block deeper than the chat at
  the top of the chat history, in both modes:
  - Chat Completion: `populationInjectionPrompts` in `public/scripts/openai.js` splices at `i + totalInsertedMessages`,
    which clamps to the end of the reversed list.
  - Text Completion: `doChatInject` in `public/script.js` inserts at `Math.min(depth + totalInsertedMessages,
    messages.length)`.

  Use that depth rather than `MAX_INJECTION_DEPTH`, which would make both loops run 10,000 times. Role: system.
- **The recall block** (`EVENTBASE_PROMPT_TAG`) keeps Core → Position and Depth, as today.
- `clearInterceptorPrompts` still empties both blocks at the start of every reply step.
- The block is the oldest part of the chat history, so when the prompt doesn't fit, SillyTavern drops it first. The
  threshold keeps the prompt under the room. The existing warning reports it if it happens anyway.

### 10. Replies while a pass runs (D11)

- Remove `runAutoSyncBeforeReply` and its call in `runEventBaseReplyStep`. Between passes there's nothing to read
  before a reply.
- In its place, if a pass is running for the open chat, the reply step waits for it before building the blocks. It
  shows a notice ("Waiting for VectFox's memory pass to finish (messages X–Y)…") with a Cancel button. There's no time
  limit.
- Cancel stops the pass through its abort signal. The reply goes out with the last committed state.
- SillyTavern's own Stop ends the wait. Listen for `GENERATION_STOPPED`, which `stopGeneration` in
  `public/script.js` emits. The interceptor's third argument (`_abort` in `vectfox_rearrangeChat`) is not that: it's a
  function an interceptor calls to cancel the generation itself. The pass keeps running.
- The Retrieval timeout keeps covering the search and nothing else.

### 11. Always on (D1)

- Retire `summarizer_injection_enabled` and `eventbase_ghost_enabled`, and every check of them. On the AutoSync page,
  remove the switches for auto-sync, Summarizer Injection and Ghosting, and their lock hints (for example
  `_disableSummarizerInjectionBecauseAutoSyncIsOff` and `#VectFox_autosync_window_lock_hint`).
- **Turning a chat's memory on.** Today that happens in the "Auto-sync this chat" checkbox handler, `settings-panel.js`
  lines 383–540. Move that logic into the eventbase feature (for example `prepareChatForPass(settings)` in
  `eventbase-chat-collections.js` or a new file), so a pass can run it. Run it when a chat's first pass is due, not
  when the chat opens, so short chats never get a collection. Keep its interactive steps:
  - several collections and none locked → `askWhichChatCollection`
  - no collection, on a branch → the fork offer, moving `_offerEventBaseFork` out of `settings-panel.js` with it
  - no collection → the first pass creates it, as Vectorize Content does for a new chat

  Drop the backlog prompt ("Catch up now / Keep up from here"), since big passes run without asking (D8). Then call
  `useChatCollection`, and stamp the marker as the handler does.
- **The per-collection auto-sync flag** stops being a user switch. It stays only as the "paused" state that
  `pauseCollectionAutoSync` sets when the provider rejects the model, so a broken model doesn't fail on every message.
  The AutoSync page shows "Paused" with a **Resume** button in place of the checkbox.
- **Status.** `getChatAutoSyncStatus` (`eventbase-workflow.js`), the AutoSync page's status line and `/vf-status`
  (`slash-commands-core.js`) treat unread messages after the boundary as normal: "N messages waiting for the next
  pass". They also give the last fullness against the threshold, and how many messages the last pass committed.

## Settings

| Change | Key | Notes |
| --- | --- | --- |
| Add | `compaction_threshold_percent` | AutoSync page, "Start a pass at", % of room. Default 75, range 20–100 |
| Add | `compaction_watermark_percent` | AutoSync page, "Unread messages kept after a pass", % of room. Default 35, range 5–90, at least 10 below the threshold |
| Add | `rolling_summary_*` | See [6](#6-the-rolling-summary-d8) |
| Retire | `summarizer_injection_enabled`, `eventbase_ghost_enabled`, `eventbase_ghost_keep_recent`, `eventbase_ghost_batch_size`, `eventbase_autosync_window_turns` | Add to `RETIRED_SETTING_KEYS` in `src/app/settings-migration-retired-settings.js`. `settings-migration-forced-values.js` pushes `eventbase_ghost_keep_recent`; make sure its push can't put the key back after it's retired. |
| Keep | `summarizer_injection_count`, `summarizer_injection_full_detail`, `summarizer_injection_max_chars` | Now apply when a pass commits |
| Keep | `eventbase_window_size` | Now also the window size of passes |
| Keep | `eventbase_autosync_settle_lag` | Its lag is now a fixed 2 messages |
| Keep | `eventbase_autosync_popup`, `autosync_show_progress_modal` | Now about passes |

Update `defaultSettings` in `src/index.js`, and its comments, to match.

## Files

| File | Change |
| --- | --- |
| `src/index.js` | Defaults; register the fullness listener next to `setMemoryCutWarning()` |
| `src/features/eventbase/compaction-core.js` | **New.** Room, fullness, should-a-pass-start, thrashing guard, watermark range, record validity |
| `src/features/eventbase/compaction.js` | **New.** The fullness listener, commit (boundary, summary, recap, record, save), finding the record, the pass-running state the reply step waits on |
| `src/features/eventbase/rolling-summary-core.js`, `rolling-summary.js` | **New.** See [6](#6-the-rolling-summary-d8) |
| `src/features/eventbase/eventbase-chat-sync.js` | `synchronizeChat` becomes the pass runner; remove `runAutoSyncBeforeReply`; add waiting with Cancel |
| `src/features/eventbase/eventbase-workflow.js` | `getCommitBoundary` lag 2; `getAutoSyncWindowSize`; `runEventBaseIngestion` gets an end for passes and its quick-exit uses it; `getChatAutoSyncStatus` |
| `src/features/eventbase/eventbase-reply.js` | Reply step: wait for a running pass, use the record, place the top block after Ghosting, stamp the reply mark |
| `src/features/eventbase/summarizer-injection.js` | Recap labels; recap from the record; `applyGhosting` boundary and keep-0; `isGhostingOn` |
| `src/features/eventbase/eventbase-injection.js` | Export `STORY_LINE_NOTE` |
| `src/features/eventbase/eventbase-extractor.js` | Export the plain call on the EventBase connection, for the summary |
| `src/features/eventbase/memory-cut-warning.js` | Share the room and count reading; rename the block |
| `src/features/eventbase/eventbase-chat-collections.js` (or a new file) | The enable flow moved out of the settings panel |
| `src/features/eventbase/index.js` | Barrel exports for whatever the panel and `src/index.js` need |
| `src/features/settings-panel/autosync-page-markup.js`, `settings-panel.js` | Remove the switches and Auto-sync window; add threshold, watermark, status, Resume |
| `src/features/settings-panel/chathistory-page-markup.js`, `settings-panel.js` | Rolling summary card, its bindings (`bindNumberSetting`), prompt Reset, Rebuild summary |
| `src/features/settings-panel/action-page.js` | Summarizer preview reads the record |
| `src/features/slash-commands/slash-commands-core.js` | `/vf-status` wording |
| `src/app/settings-migration-retired-settings.js`, `settings-migration-forced-values.js` | Retire the keys |

## Tests

Update these. They test behaviour this plan changes, so expect real changes rather than renames:

`Eventbase-test.spec.js`, `action-page.test.js`, `autosync-page.test.js`, `eventbase-autosync-in-use.test.js`,
`eventbase-autosync-marker.test.js`, `eventbase-autosync-popup.test.js`, `eventbase-autosync-status.test.js`,
`eventbase-collection-in-use.test.js`, `eventbase-ingestion-stop.test.js`, `eventbase-open-chat-run.test.js`,
`eventbase-settle-lag.test.js`, `eventbase-shorter-chat.test.js`, `eventbase-window-resend.test.js`,
`interceptor-master-switch.test.js`, `memory-cut-warning.test.js`, `public-api-contract.test.js`, `public-api.test.js`,
`search-requests-carry-signal.test.js`, `settings-migration-forced-values.test.js`,
`settings-migration-retired-settings.test.js`, `slash-commands-core.test.js`, `slash-commands.test.js`,
`summarizer-injection.test.js`.

Add:

- `compaction-core.test.js`:
  - the room in both modes
  - fullness at, below and above the threshold
  - the watermark range: long and short messages, everything unread, nothing unread, the held-back exchange
  - the thrashing guard
  - record validity: same collection, a fork, an unrelated collection
- `rolling-summary-core.test.js`: prompt filling, the first summary, splitting into calls, a failure keeping the
  previous summary
- Ghosting: never past the boundary; read messages after the boundary stay; no record means nothing taken out; the
  World Info floor still holds; keep-0
- Recap: `#` labels, oldest first, Max size dropping the oldest
- Reply step: waits for a running pass; Cancel; SillyTavern's Stop; no wait when no pass runs
- Commit: all or nothing; a failed window stops the boundary; a failed summary still commits

## Docs

Update `Doc/features/recent-memory.md`, `Doc/technical/auto-sync.md`, `Doc/features/eventbase.md`,
`Doc/getting-started/first-setup.md` (step 4 no longer turns anything on), `Doc/features/slash-commands.md`,
`Doc/technical/dev_helper.md`, `Doc/technical/collection_helper.md` and `Doc/developers/public-api.md` wherever they
describe what changed. Add a short section on the rolling summary.

## Checks in SillyTavern

Run these by hand with the Qdrant backend, once with Chat Completion and once with Text Completion:

1. **A new chat.** Chat until a reply's prompt passes the threshold. A pass starts after that reply. The next prompt
   (the Prompt Itemization view, or the console) has the summary and recap at the top of the chat history, and no
   committed messages. Its token count is near the watermark plus the parts VectFox doesn't manage.
2. **Between passes.** The prompt is identical, byte for byte, from its start through the last message before the
   recall block. With llama.cpp, its log shows the cached prompt being reused.
3. **Sending during a pass.** The reply waits, with the notice. Cancel works, and so does SillyTavern's Stop.
4. **Deleting messages** back past the boundary. The previous record, and its summary, take over.
5. **A branch** from an old message, with a forked collection. The parent's record applies.
6. **Editing** a committed message. It comes back into the prompt verbatim.
7. **Swiping** the latest reply. Nothing VectFox stores changes.
8. **Too big without the chat.** Make the system prompt or lorebook alone exceed the threshold. One notice, and no
   pass after pass.
9. **Manual Vectorize Content** on an unread stretch. It commits.
10. **A rejected model.** The collection pauses, and Resume restarts it.
11. **`npm test`** passes.

## Order of work

1. Measuring fullness, `compaction-core.js` with its tests, and the settings keys and migrations.
2. The pass: the watermark range, the ingestion end, commit and record. The reply-step wait.
3. Ghosting up to the boundary, the stored recap with `#` labels, and the top block's placement.
4. The rolling summary.
5. Always on: the enable flow, the settings UI, status and `/vf-status`.
6. Docs, then the checks above.

## Out of scope

- Things in vanilla SillyTavern that change the prompt above the chat history every turn: lorebook entries switching
  on and off, Author's Note, macros such as `{{random}}` and `{{time}}`. Also LoreBase's picks. These still break
  prompt caching when they change.
- The Similharity plugin, the vector backends and StoryArc's own logic.
- Merging upstream. After this lands, upstream updates are merged by hand, so keep the changes as contained as the
  layering allows.
