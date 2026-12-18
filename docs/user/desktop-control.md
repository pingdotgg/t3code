# Desktop control (beta)

Let your agents use your Mac like a person at the keyboard. They look at the screen, then click, type, scroll, drag along any path, hold keys, press shortcuts (including macOS ones such as Spotlight and Mission Control, with the keys you've set) and open apps, using their own cursor. They can also draw on your screen, such as arrows, lines, circles, highlights, panels and labels in any size, to show you where things are or write an answer where you're looking. They don't ask before each action, though they can point at a spot and pause first so you can stop them.

## Turn it on

Desktop control is in beta. It works in the TruHub desktop app on a Mac.

1. Start TruHub with the `desktop_control` feature flag, for example `T3CODE_FEATURE_FLAGS=desktop_control`.
2. Check **Settings → Labs → Desktop control**. It's on by default once the flag is set, and you can turn it off there at any time.
3. In **System Settings → Privacy & Security**, allow **Screen & System Audio Recording** and **Accessibility** for TruHub, then restart TruHub.

Then ask an agent in one of your threads to do something on your Mac, such as "open TextEdit and write a shopping list", or "show me where the export button is".

## Ask from the pill

Hold Control and press Shift twice, anywhere on your Mac, to open TruHub's pill, then type what you want and press Return. You can also open it from the pointer button at the bottom of TruHub's sidebar, from the command palette ("Ask TruHub on this Mac"), or from TruHub's icon in the menu bar.

- **One conversation while it's open:** your first request starts a new thread with your default model, and every request after it goes to that same thread. Close the pill (its × or Escape) to finish; the next time you open it starts a new thread. Pill threads run in the background: they're snoozed, so they don't notify you when the agent finishes, and the answer shows under the pill instead.
- **An agent is working:** your request goes to that agent straight away and stops what it was doing on screen, so you can steer it ("no, the blue one").
- **Talk instead of typing:** press the microphone. Listening stays on until you press it again. What you say is sent once you stop talking; the pill waits longer when you trail off mid-sentence ("the question was for…"). Speech is turned into text on your Mac.
- **Answers appear under the pill:** the agent's reply is typed out on screen as it arrives, so you don't need to open TruHub to read it. It stays until your next request or until you close the pill.

The pill stays open until you close it, showing what the agent is doing. Drag it anywhere; it keeps that spot and follows your pointer to whichever screen it's on. Double-click it to put it back above the window you're working in. The agent can move it too, for example when it covers something it needs.

## Click by description (optional)

With a click finder set up, agents can click things by name, such as "the Send button in Slack", instead of guessing where to click from a screenshot. It is faster and more accurate on big or crowded screens. In **Settings → Labs → Desktop control**, enter the **Click finder URL** and **Click finder key** your admin gave you. Without them, agents still click by looking at screenshots.

## What to know

- **The agent has its own cursor.** While it works, your pointer is hidden and parked. When the agent finishes, your pointer comes back where you left it, or wherever you moved it in the meantime. Windows the agent clicks come to the front.
- **Stop it any time.** Press Escape twice, press Stop on the pill, or press Control-Option-Escape. The agent's turn ends and it can't use the desktop again until you send it a message.
- **Drawings stay until they're cleared.** They're indigo unless you ask for a colour, such as "circle it in red". Clear them from TruHub's icon in the menu bar, ask the agent, or turn desktop control off in Settings.
- **Screenshots go to your model provider.** Each time the agent looks, it sends a picture of one display, including its own cursor and drawings, to the provider the thread uses.
- **Only your own threads can use it,** from any device you drive them from.
