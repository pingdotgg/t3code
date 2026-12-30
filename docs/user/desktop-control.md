# Tandem (beta)

Let your agents use your Mac like a person at the keyboard. They look at the screen, then click, type, scroll, drag along any path, hold keys, press shortcuts (including macOS ones such as Spotlight and Mission Control, with the keys you've set) and open apps, using their own cursor. They can also draw on your screen, such as arrows, lines, circles, highlights, panels and labels in any size, to show you where things are or write an answer where you're looking. They don't ask before each action, though they can point at a spot and pause first so you can stop them.

## Turn it on

Tandem lets your agents see and use your Mac. It is in beta and works in The Hub desktop app on a Mac.

1. In **System Settings → Privacy & Security**, allow **Screen & System Audio Recording** and **Accessibility** for The Hub, then restart The Hub.
2. Check **Settings → Labs → Tandem**. It's on by default, and you can turn it off there at any time. While it's on, its other settings are in **Settings → Tandem**.

Then ask an agent in one of your threads to do something on your Mac, such as "open TextEdit and write a shopping list", or "show me where the export button is".

## On Windows

Tandem also works in The Hub desktop app on Windows, on by default in **Settings → Labs → Tandem**, with no permissions to grant. Agents look at the screen, then click, type, scroll, drag, hold keys, press shortcuts and open apps by their Start menu name, using your real mouse pointer. When they type Command shortcuts such as Command-C, Windows gets Control-C. Press Escape twice quickly to stop them, or move your mouse to take it back. When the agent finishes, the pointer goes back to where you left it.

Drawing on screen and the agent's own cursor are Mac-only for now, and so is voice outside the live session, so on Windows you usually ask Tandem from a thread in The Hub.

To ask from anywhere, turn on **Settings → Tandem → Live session (experimental)**, which needs the desktop app. A pill then sits at the top of your screen. Click it, type what you want and press Enter (Shift-Enter adds a line); you can add to it or correct it while Tandem works. Answers and questions appear on cards near your pointer. Clicks go through a card, and one that is in the way moves aside; point at it again to close it. Drag the pill to move it, or double-click it to put it back. You can also [talk to it](#live-session-experimental), with the same keys as on a Mac. It hears you through TruSphere if your account has access and there's room. To let it hear you the rest of the time, press **Download** under that setting: your PC then turns what you say into text itself, in English only, with a speech model of about 731 MB. It uses about 1.2 GB of memory while you talk and lets it go a few minutes later. Without the model, a card says when it can't hear you and the microphone turns off.

## Ask from the pill

Press **Option-Space** (or hold Control and press Shift twice), anywhere on your Mac, to open Tandem's pill, then type what you want and press Return (Shift-Return adds a line; Up and Down recall past prompts). You can also open it from the pointer button at the bottom of The Hub's sidebar, from the command palette ("Ask Tandem"), or from Tandem's icon in the menu bar.

- **One conversation while it's open:** your first request starts a new thread with your default model, and every request after it goes to that same thread. Close the pill (its × or Escape) to finish; the next time you open it starts a new thread. If The Hub restarts while the pill is open, your next request carries on in the same thread. Tandem's threads run in the background: they're kept in a Tandem group under Snoozed, so they don't notify you when the agent finishes.
- **Tandem is still working:** your request goes to it straight away. What it is doing on screen finishes first, unless you say to stop ("stop", "cancel", "wait", "hold on", "never mind", "don't") or correct what you just said.
- **Move Tandem to another thread:** open the thread in The Hub on the web or desktop and choose **Use this thread for Tandem** in the command palette, or ask any agent to "use this thread for Tandem". The pill says which thread it now talks to, and the thread it leaves keeps working. This lasts until you close the pill.
- **Talk instead of typing:** press the microphone. Listening stays on until you press it again. While you talk with nothing typed, the pill shrinks to a small one; click it to type, and press Return or Escape to shrink it again. What you say is sent once you stop talking; the pill waits longer when you trail off mid-sentence ("the question was for…"). Speech is turned into text on your Mac.
- **Mute it by asking:** say "stop listening", or ask an agent in any thread to turn listening off or on. The pill chimes and shows the change, and the microphone never goes on while the pill is hidden.
- **Half a sentence:** **Wait for finished sentences** is on by default (in Settings → Tandem; turn it off there and the pill sends what you've said once you stop talking). The pill sends a request only once you've finished the sentence and paused, and waits longer after "um", "and" or a comma. Press Return or the send button to send what you've said right away. If a request still goes out before you finish and you carry on within a few seconds, the whole thing is sent again as one request. The agent is told it replaces the cut-off one, and stops work on that one if it can. The cut-off message stays in the thread. Tandem starts on its best guess at what you mean while you're still talking, and adjusts or drops that work as the rest arrives. Openers on their own, such as "um" or "can you", are held until you say more (or press Return). If it can't guess yet, nothing shows under the pill; once you've been quiet for a few seconds, it asks you a short question.
- **Ask it to tell another thread:** "tell the rollout thread to update the waypoint" goes to that thread as your own message, so its agent acts on it without asking you to confirm there. Messages that agents send each other on their own still say they came from an agent.
- **It speaks up only when it needs to:** when Tandem just does what you asked, the pill says nothing: the work stopping is the sign it's done. When you ask a question, something fails, it needs something from you, or the result isn't visible on screen, a short reply is typed out under the pill, and it can read it aloud if you ask. Everything else it writes stays in the thread. If the answer is too long for the card, choose **Show full answer**.

The pill stays open until you close it, showing what the agent is doing. Drag it anywhere (dropping it near the top snaps to left, centre, or right along the top rail); double-click it to put it back at top centre. The agent can move it too, and clicks pass right through it when needed.

## Click by description (optional)

With a click finder set up, agents can click things by name, such as "the Send button in Slack", instead of guessing where to click from a screenshot. It is faster and more accurate on big or crowded screens. If you're signed in to TruSphere, it's already on: when an agent clicks something by name, a screenshot of the display goes through TruSphere to Truly Free's click finder. To stop that, turn off **Use TruSphere click finder** in **Settings → Tandem**. To use your own, enter its **Click finder URL** and **Click finder key** there. If yours doesn't answer, clicks go through TruSphere until it does, unless you've turned that off; **Settings → Tandem** says when this happens. Without a click finder, agents still click by looking at screenshots.

Everyone on TruSphere shares one click finder, so when several people click at once, clicks take turns and are slower than usual. The pill says so while a click is waiting, and **Settings → Tandem** shows how many people are using it.

### Stream your screen while you talk

When a click finder is set up, **Settings → Tandem → Listening screen stream** is on by default at **2 fps**, so the click finder already has your screen when the agent wants to click. You can switch it between **Off**, **1 fps**, and **2 fps** there at any time. Without a click finder URL configured, this stream captures and sends nothing. It never goes through TruSphere.

- Your Mac sends the active display only while the pill's mic is on, and only the parts that changed. While frames are being sent, the pill shows a small display indicator.
- The click finder keeps the last 10 pieces for your Mac in memory only. It erases them when the mic goes off, or after 30 seconds without a new one.
- They are never saved to disk or logged, no person views them, and they are not used for training.

## Choose how the agent's cursor looks

In **Settings → Tandem**, pick a **Cursor style** and a **Cursor color**. The cards show each style in your chosen color.

- **Named pointer** (the default): an arrow with a small "Tandem" tag, so you can always tell it from your own pointer.
- **Glass orb**: a small glass marble.
- **Precision reticle**: a see-through ring, so you can see exactly what it's about to click.
- **Orb lens**: glides as an orb and clears into a ring when it stops over something or clicks.

Choose one of six colors, or the dashed circle for any color you like. The change shows up on your Mac within moments; if an agent is in the middle of a step, it shows once that step is done. The cursor follows your Mac's light or dark mode, and with **Reduce motion** turned on in System Settings it stays still between moves.

## Answers on screen

The reply under the pill is small and easy to miss. With **Settings → Tandem → Answers on screen** on (the default), when you ask about something on your screen, such as "what's this thread doing?", the agent writes the answer on a glass card right beside it, without covering what you're reading, and the pill shows just a short title. Answers to general questions stay under the pill.

## Memory

With **Settings → Tandem → Tandem memory** on (the default), agents stop relearning your Mac every time. Each agent reads a short note about your Mac when it starts using the desktop, and adds to it when it learns something, such as which browser you use, where an app's window usually is, or a faster shortcut. Every provider reads the same note.

The note is shown right under the switch: read it, fix it or delete lines there. Each line is `- key: fact`. Under **This Mac** go your apps and setup; under **Techniques** go tips that work on any Mac. Agents won't save passwords, email addresses or phone numbers, but don't type personal details in yourself either.

## Hand routine steps to a fast model (optional)

Looking at screenshots is the slow, costly part of Tandem. With an **Actor model** set in **Settings → Tandem**, the thread's agent describes simple steps, such as "click Sam Rivera in the sidebar" or "type in the message composer", and a fast vision model finds them on screen, does them, and checks they worked. The agent still decides what to do. The actor hands back to it only when it can't find something or the screen doesn't show what the agent expected.

The actor must be a model API you add in **Settings → Providers**, such as Claude Haiku, an OpenAI or Gemini model, OpenRouter, or a local model server. Screenshots go to that model's provider as well as the thread's. **Planner model** picks the model for requests from the pill; off uses your default model.

## Extended tools

With **Settings → Tandem → Extended tools** on (the default), agents can read your screen as text, press buttons and fill fields by name, arrange windows across displays, and list, open and switch tabs in Brave, Chrome and Safari. They then need screenshots far less often. Turn it off there at any time.

The first time an agent works with browser tabs, macOS asks whether The Hub may control that browser. Window titles, on-screen text and tab addresses the agent reads go to your model provider.

## Real-time voice (experimental)

**Settings → Tandem → Real-time voice (experimental)** turns on faster, clause-streaming voice input in the pill: Tandem starts reads and reversible navigation as soon as an actionable clause settles, and waits for your finished utterance before sending, deleting, buying, or changing roles. Turning it on replaces **Wait for finished sentences**; changes apply the next time listening starts.

## Live session (experimental)

**Settings → Tandem → Live session (experimental)** makes the pill follow you while you talk instead of waiting for a finished request:

- Work starts as soon as Tandem knows what you want done and to what. Two requests in one breath become two pieces of work.
- Say more and it is added to what's running. Correct yourself ("no, the other window") and that piece of work restarts with what you meant. Drop something ("never mind the email") and it ends.
- Ask clearly for something that can't be undone ("send that to Brian") and Tandem does it. When it isn't sure, it shows what it would send, delete or change and to whom, beside the window it works in. Say "yes" to go ahead, or say what to change. Closing that window is a no.
- When several pieces of work need your screen, they take turns, and none of them clicks, types or moves a window while you use the mouse or keyboard.
- Talk that isn't for Tandem, such as a phone call or someone else in the room, is ignored.
- To tell us something is wrong with Tandem or The Hub, ask it to report it: "report a problem with Tandem, it keeps missing my first word". It sends what you said went wrong and recent logs, plus what Tandem did in the last 15 minutes if it's about Tandem, and doesn't ask you to confirm. The logs hold none of your words. This works where **Report a problem** is available, and in any thread too.
- Say just "stop", press Escape twice, or press Stop on the pill to stop everything it's doing.

While the live session is on, the Control key starts and stops listening anywhere on your computer (on Windows, except over an app running as administrator):

- **Press Control twice** to start listening, and twice again to stop.
- **Tap Control, then press and hold it** to talk only while you hold it. Listening starts after a second, and what you said during that second counts. Let go when you're done; Tandem carries on with what you asked.

Pressing any other key, clicking or scrolling while you hold Control ends it, so shortcuts such as Control-C work as usual.

You can also tell Tandem to **stop listening**, which turns the microphone off, or to **go to sleep**. Asleep, the pill shows a moon and Tandem ignores everything you say; work already running carries on. When it's connected through TruSphere, just ask for it to wake it. Otherwise it can't hear you call it back: press the pill's microphone or press Control twice.

When you lock your computer, Tandem turns its microphone off, with the live session on or off. Work already running carries on. After you unlock, the microphone goes back to what it did before: on, asleep or off.

With **Read replies aloud** on, the live session says its replies instead of writing them on screen. Tandem leaves its own voice out of what it hears, and you can talk over a reply to cut it off. While it's listening, macOS may turn other apps' sound down a little.

To see everything it's working on, open **Tandem live session** at the bottom of the sidebar, or **Settings → Tandem** on your phone. Each piece of work shows what it's for and the last thing it found. From there you can open its transcript, end it, clear it once it's done, or stop everything. This work stays out of your thread list. To keep a piece of it or reply to it yourself, choose **Keep as a thread**, or ask Tandem to keep it. Work that changes files in one of your projects, or that you share or link to a pull request, becomes a thread on its own. Finished work also leaves by itself when you ask for something on another subject. The board also says how Tandem is hearing you right now; on the pill, a green dot means it's connected through TruSphere.

It is off by default, and changes apply the next time listening starts. Tandem picks one of two ways to hear you and switches between them by itself, keeping your words and the work in progress:

- **Connected through TruSphere**, if your TruSphere account has access and there's room. Your microphone's sound goes to Truly Free's own computers, which turn it into text and decide what to do. That includes while Tandem is asleep, so it can hear you wake it. When listening is off, nothing is sent.
- **Using your own subscription**, the rest of the time. Your computer turns speech into text (on Windows, once you've [downloaded its speech model](#on-windows)), and the last half minute of what you said goes to a fast model on a subscription you're signed in to: Claude Haiku, or a small GPT model through Codex. That uses some of your plan's usage while you talk.

Either way, what you say is kept in memory only, never in a thread or a log. If no fast model can answer, the pill works the way it does with the live session off. **Wait for finished sentences**, **Real-time voice** and **Gemini Live** don't apply while it's on.

## Hearing replies

**Settings → Tandem → Voice → Read replies aloud** makes Tandem say every reply it shows. Off, it reads one only when you ask to hear it. You can also just ask your agent: "turn voice on", "use a British voice", "speak a bit faster".

**Tandem voice** picks who speaks: **Apple** (your Mac's system voice, set in System Settings → Accessibility → Spoken Content) or **Kokoro**, a more natural voice that runs on your own computer, starts in about half a second, and sends nothing anywhere. The first time you choose Kokoro it downloads about 230 MB; until that finishes, a Mac keeps using Apple's voice. Pick a Kokoro voice and speed, and use **Preview** to hear it.

On Windows, Kokoro is the only voice, and replies are heard rather than shown, unless the live session is on.

## Talk with Gemini Live (optional)

If your TruSphere admin has given you access, **Settings → Tandem → Voice → Tandem voice** also offers **Gemini Live**. Pick it and the pill talks with you: it answers small talk itself, you can talk over it, and anything that needs doing goes to the Tandem agent, whose answer it then reads out. What you asked stays in the thread as text.

While the pill is listening with Gemini Live, your microphone audio goes to Google and the pill says **To Google**. Nothing is sent when it isn't listening, and your screen never goes to Google. There is no key to enter: The Hub gets a short-lived pass from TruSphere for each conversation. If it can't get one, the pill uses your Mac's own voice recognition instead and tells you.

**Wait for finished sentences** and **Real-time voice** apply to Apple voice only.

## Task ledger and reader card

With **Settings → Tandem → Task ledger & reader card** on (the default), Tandem keeps a to-do list across conversations (turn it off there at any time). When a thread Tandem handed work to finishes, fails or needs you, Tandem hears about it. Replies under the pill stay short, and longer answers open in a card you can scroll.

The thread the pill is talking to also lists the open tasks, with their threads and pull requests: in its thread details on the web and desktop, and above the composer on a phone.

To see the list from anywhere, use the tasks button next to **Ask Tandem** at the bottom of the sidebar, where you can mark tasks done, reopen or remove them. On a phone, **Settings → Tandem** lists each Mac's open tasks; tap one to mark it done.

## Routines and screen capture

**Settings → Tandem → Routines and screen capture** is on by default (turn it off there at any time).

- **Routines:** after an agent has done something on your Mac, ask it to "save that as a routine called datto components". Later, ask it to run that routine, list your routines, or change or remove one. Stopping the agent stops a running routine too.
- **Capture:** ask for a screenshot or a short screen clip (up to 15 seconds, no sound) as a file, to attach or send somewhere. The Hub keeps the latest 50 captures, up to 100 MB.
- **Android phones:** a phone connected to your Mac over wireless debugging shows up with the other devices, and agents use it the same way. One thread at a time can drive it.

## What to know

- **The agent has its own cursor.** While it works, your real pointer is hidden and a parked copy stays where you left it while Tandem's cursor launches out of the pill and returns when finished. Move your mouse at any moment to take control right back. Windows the agent clicks come to the front.
- **Stop it any time.** Press Escape twice, press Stop on the pill, or press **Command-Shift-Period** (or Control-Option-Escape). The agent's turn ends and it can't use the desktop again until you send it a message. When the agent pauses with a countdown pill, press **Tab** to let it proceed immediately.
- **Drawings stay per display until cleared.** Platters use Liquid Glass and can be dragged; hover any drawing and click its × to dismiss it on screen, clear from Tandem's menu bar icon, ask the agent, or turn Tandem off in Settings.
- **Screenshots go to your model provider.** Each time the agent looks, it sends a picture of one display, including its own cursor and drawings, to the provider the thread uses.
- **Only your own threads can use it,** from any device you drive them from.
