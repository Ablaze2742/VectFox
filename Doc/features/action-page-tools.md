# Tools on the Action page

4 tools on the **Action** page let you look inside VectFox: what it stored, what it cleans out of your messages, and what it would put in the prompt.

## What's on this page

- [Database Browser](#database-browser)
- [Text Cleaning](#text-cleaning)
- [Query Tester](#query-tester)
- [Summary and recap preview](#summary-and-recap-preview)

## Database Browser

The **Database Browser** shows everything VectFox stored: the collection of every chat, and every lorebook you use with LoreBase. Press **Open browser** on the **Memory** card.

From there you can pause, rename, lock, export, import and delete a collection, and **View chunks** shows its events, where you can fix or delete any one of them. Each chat's StoryArc links export to a file and import back, so you never pay to link the same chat twice. Its **Search** page looks through every collection at once, and **Size Inspector** finds entries big enough to bloat the prompt.

[Vectorizing a chat](vectorizing.md#collections-and-which-ones-a-chat-reads) explains which collections a chat reads.

## Text Cleaning

**Text Cleaning** strips the junk out of every message before VectFox reads it: HTML formatting, the AI's thinking, and game-system blocks like MVU's status panels. Press **Edit patterns** on the **Memory** card.

The default preset, **MVU**, already strips all of that, and VectFox updates add new MVU tags to it. If your cards put other junk in their replies, pick **Custom**, tick the built-in patterns you want, and add your own. **Test a pattern** tries one on sample text first, and **Import and export** saves your whole setup to 1 file.

## Query Tester

The **Query Tester** answers "what would VectFox remember if I said this?". Press **Test a query** on the **Checks** card, type a message, and press **Run retrieval**.

It runs the same search a reply runs, with your settings and collections, and shows the block of events it would put in the prompt. If StoryArc picked them, it names the rule it used. If it finds nothing, it tells you why, like no collection being locked to this chat. It gets the same time as a reply's search, too: past it, it stops and names the step that was still running, and what to change.

Nothing goes into your chat or your prompt. But it's the real search, so it makes the same model calls a reply does: your embedding model, and StoryArc or Agent Mode when one is on.

## Summary and recap preview

**Summary and recap preview** shows the block at the top of the chat history, as the newest memory pass stored it: the rolling summary in its template, then the recap of the newest events. Press **Preview block** on the **Checks** card. It shows which message the pass ended at and how many messages it took out of the prompt, and puts nothing into it.

Before the first pass, it says nothing would be injected yet, and why. [Recent memory and memory passes](recent-memory.md) explains the passes.

[Back to the README](../../README.md)
