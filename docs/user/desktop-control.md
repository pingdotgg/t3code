# Desktop control (beta)

Let your agents use your Mac like a person at the keyboard. They look at the screen, then click, type, scroll, drag, press shortcuts and open apps, using their own cursor. They can also draw on your screen, such as arrows, circles, highlights and labels, to show you where things are. They don't ask before each action.

## Turn it on

Desktop control is in beta. It works in the TruHub desktop app on a Mac.

1. Start TruHub with the `desktop_control` feature flag, for example `T3CODE_FEATURE_FLAGS=desktop_control`.
2. Check **Settings → Labs → Desktop control**. It's on by default once the flag is set, and you can turn it off there at any time.
3. In **System Settings → Privacy & Security**, allow **Screen & System Audio Recording** and **Accessibility** for TruHub, then restart TruHub.

Then ask an agent in one of your threads to do something on your Mac, such as "open TextEdit and write a shopping list", or "show me where the export button is".

## Click by description (optional)

With a click finder set up, agents can click things by name, such as "the Send button in Slack", instead of guessing where to click from a screenshot. It is faster and more accurate on big or crowded screens. In **Settings → Labs → Desktop control**, enter the **Click finder URL** and **Click finder key** your admin gave you. Without them, agents still click by looking at screenshots.

## What to know

- **The agent has its own cursor.** While it works, your pointer is hidden and parked. When the agent finishes, your pointer comes back where you left it, or wherever you moved it in the meantime. Windows the agent clicks come to the front.
- **Stop it any time.** Press Escape twice, press Stop on the small bar at the top of the window it is working in, or press Control-Option-Space. The agent's turn ends and it can't use the desktop again until you send it a message.
- **Drawings stay until they're cleared.** They're indigo unless you ask for a colour, such as "circle it in red". Clear them from TruHub's icon in the menu bar, ask the agent, or turn desktop control off in Settings.
- **Screenshots go to your model provider.** Each time the agent looks, it sends a picture of one display, including its own cursor and drawings, to the provider the thread uses.
- **Only your own threads can use it,** from any device you drive them from.
