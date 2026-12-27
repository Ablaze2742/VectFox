# Recent memory and memory passes

The search answers 1 question: "which old event matters for this message?". But every reply needs a second one answered too: "what just happened lately?". Who's in the room, the deal struck 2 replies ago, the thread you're in the middle of.

That shouldn't have to win a search to get in. So VectFox keeps a short block at the top of the chat history that is always there: a **rolling summary** of the story so far, and a **recap** of the newest events. Both are built by a **memory pass**, and a pass also takes the messages it read out of the prompt (**Ghosting**), so the chat stops growing the prompt without limit.

All three are always on while VectFox is on. There are no switches for them, just a few numbers.

## What's on this page

- [How a pass works](#how-a-pass-works)
- [What the prompt looks like](#what-the-prompt-looks-like)
- [The rolling summary](#the-rolling-summary)
- [The recap](#the-recap)
- [Ghosting](#ghosting)
- [When a pass can't run](#when-a-pass-cant-run)
- [What each setting does](#what-each-setting-does)

## How a pass works

SillyTavern's **room** is the **Context Size** less the **Response length**: the tokens a prompt may fill. VectFox measures how full each reply's prompt was, as a share of the room. That is the **fullness**.

- **A pass starts when a reply's prompt reaches the threshold.** The **Pass threshold** is 75% of the room by default. Until then VectFox reads nothing and takes nothing out, so a short chat sends all of itself, word for word.
- **It reads the oldest unread messages** until what's left unread fits in the **Unread messages after a pass** share, 35% of the room by default. The latest exchange, the last 2 messages, is always held back, as a swipe or a regeneration could still change it.
- **Then it commits.** Everything the pass read up to its boundary message comes out of the prompt, the summary is updated, the recap is built, and a **pass record** is saved on the boundary message. The record sits in your chat file, so a branch carries it as far as it was split.

Think of a desk that you only clear when the pile gets tall: at 75% you file the oldest papers until the pile is down to 35%, and leave a note on top saying what's in the drawer.

A pass runs in the background after a reply. If you send a reply while 1 is running, VectFox waits for it and shows a notice with a **Cancel** button. Cancel stops the pass, and the reply goes out with the last committed state. SillyTavern's own Stop ends the wait and leaves the pass running. A pass that is stopped, cancelled or interrupted by a chat change commits nothing: the windows it already read stay read, and the next pass commits them.

The pass is all or nothing. Nothing a reply reads, the boundary, the summary and the recap, changes until the record is saved.

## What the prompt looks like

From the top of the chat history down:

1. **The top block**: the summary in its template, then the recap.
2. **The messages not yet read**, word for word.
3. **The events the search recalled**, at the depth you set on the **Core** page.

The top block sits just above the first message that is left, so it reads as the start of the story. Between passes the unread messages grow, and the start of the prompt never changes, which also keeps a provider's prompt cache working. It only changes when a pass commits.

## The rolling summary

The summary is built on the EventBase model. Each pass writes a new one from the previous summary and the messages it committed, in calls of **Messages per call** messages, the answer of each call the base of the next. A summary this way never grows past **Summary length** words.

The first pass reads from the chat's first message. In a chat that is already long, that is several calls, shown on the progress panel.

If a call fails, the previous summary stays, and the pass still commits. The next pass summarizes from where the last summary stopped, so nothing is lost. **Rebuild summary**, on the **ChatHistory** page, writes the whole summary again from the first message up to the boundary, after you edited the **Prompt** or the model, say.

## The recap

The recap is the newest events, 15 by default, built when the pass commits and kept in its record. Each line carries the number of the message it comes from:

```
<VectFoxSummarizer>
The newest recorded events, oldest → newest. Each line starts with its position in the conversation: a smaller # happened earlier. Do not quote these numbers.
- #212: Kai agreed to walk Yuki to the harbor before dawn.
- #218: They were ambushed in the alley, and Yuki took a knife wound to the arm.
- #224: Kai carried her into the apothecary and demanded a healer.
</VectFoxSummarizer>
```

The numbers are places in the chat, not "turns ago", because unread messages follow the recap between passes. With **Full event detail** on, the default, each line also carries the event's fields: the cause, the result, who, where, what items, when, and the open threads.

A size cap keeps it in check. **Max size**, in the **Advanced** view, 10,000 characters by default, caps the block. When the events run over, the oldest are left out and the newest stay. 0 means no cap.

**[Summary and recap preview](action-page-tools.md#summary-and-recap-preview)**, on the **Action** page, shows the stored top block exactly as the prompt gets it.

## Ghosting

Once a pass has committed, the raw text of the messages it read is just paid for twice. Those turns already live in EventBase and in the summary. So Ghosting takes every message up to the boundary out of the prompt, and keeps none of them word for word.

- **Nothing is deleted.** Ghosting only takes messages out of the prompt being sent. Your chat and its saved file stay untouched, and it starts fresh every turn, so there's nothing to undo and branches are safe.
- **It scales to any length.** A 2,000-message chat sends about as much as a 200-message one: the summary, the recap, and the messages since the last pass.
- **The latest message is never taken out**, nor a message that was not read.
- **World Info is safe.** Ghosting never takes out a message World Info still needs to scan, and it waits while World Info can scan the whole chat. So keyword triggers keep firing.
- **Edited messages stay.** Edit the words of a message after EventBase read it, and it stays in the prompt word for word, since its events no longer say what it says. It goes once EventBase reads it again: in **Vectorize Content**, set **Start from message** and **End at message** around it and turn on **Read windows already read again**. Re-rolling a picture or a background doesn't count as an edit, as VectFox looks at the words, not the markup around them.
- **A memory left out gets a warning.** With **Position** on the **Core** page at **In chat, at a depth**, VectFox's blocks sit in the chat history. SillyTavern fills the chat history from the newest message back and leaves out whatever doesn't fit your context. If that leaves out the memory or the recap, the AI sees neither the old messages nor what stood in for them. So a yellow toast tells you the **Context Size** that turn needed, with some room to spare, rounded up. Set it, then regenerate. Save your preset too: switching to a connection profile loads the preset's saved values, so a Context Size you never saved goes back to the old one.
- **Summaries stay.** When a summarizer tells VectFox which messages its summaries stand for, Ghosting never takes a summary out. It takes out the messages EventBase read around it. That's done through the public API, in [VectFox for extension developers](../developers/public-api.md).

## When a pass can't run

- **The room is too small.** If what a pass would leave unread can't fit under the watermark, because 2 messages already fill more of the room than that, VectFox says so with a toast naming the setting to change, rather than reading nothing quietly.
- **The EventBase model is rejected.** When the provider rejects the model, VectFox pauses the passes for that chat and says why. Fix the model on the **ChatHistory** page, then press **Resume** on the **AutoSync** page.
- **Another collection is in use.** A pass reads and writes the chat's collection in use, the one shown at the top of the **AutoSync** page, and none in use means no pass.
- **The first prompt is full.** With no pass yet, a chat whose prompt is already past the threshold starts its first pass on the next reply, and the first pass reads from message 1.

## What each setting does

![Memory passes on the AutoSync page](../../image/recent-memory.webp)

On the **AutoSync** page:

| Setting | What it does |
| --- | --- |
| **Pass threshold** | The share of the room a reply's prompt must reach to start a pass, from 20% to 100%, 75% by default |
| **Unread messages after a pass** | The share of the room the unread messages may fill when a pass ends, from 5% to 90%, 35% by default. Kept at least 10 points under the threshold |
| **Events in the recap** | How many of the newest events the recap holds, from 1 to 50, 15 by default |
| **Max size (chars)** | In the **Advanced** view. The most characters the recap may hold, 10,000 by default. 0 means no cap |
| **Full event detail** | Adds each event's fields to its line. On by default |
| **Resume** | Shows only while the passes of this chat are paused. Starts them again |

On the **ChatHistory** page, the **Rolling summary** card:

| Setting | What it does |
| --- | --- |
| **Prompt** | What the model is asked, with `{{words}}`, `{{summary}}` and `{{messages}}` filled in. Empty is the default |
| **Summary length** | The words the summary should stay within, 200 by default, from 25 to 1000 |
| **Response length** | The tokens a summary call may answer with. 0, the default, is the EventBase model's **Max output tokens** |
| **Messages per call** | How many messages go into each call, 40 by default, from 1 to 250 |
| **Template** | How the summary sits in the prompt, `[Summary: {{summary}}]` by default |
| **Rebuild summary** | Writes the whole summary again, from the first message up to the boundary |

[Back to the README](../../README.md)
