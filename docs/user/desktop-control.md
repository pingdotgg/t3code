# Desktop control (beta)

Let your agents use your Mac like a person at the keyboard: they look at the screen, then click, type, scroll, press shortcuts and open apps. They don't ask before each action.

## Turn it on

Desktop control is in beta and works only when the TruHub server runs on a Mac.

1. Start the server with the `desktop_control` feature flag, for example `T3CODE_FEATURE_FLAGS=desktop_control`, then restart TruHub.
2. Check **Settings → Labs → Desktop control**. It's on by default once the flag is set, and you can turn it off there at any time.
3. In **System Settings → Privacy & Security**, allow **Screen & System Audio Recording** and **Accessibility** for TruHub. If you started the server from a terminal, allow that terminal instead. Restart it afterwards.

Then ask an agent in one of your threads to do something on your Mac, such as "open TextEdit and write a shopping list".

## What to know

- **Stop it with Escape.** Hold Escape on the Mac, or press Stop in the thread, and the agent stops before its next action.
- **Screenshots go to your model provider.** Each time the agent looks, it sends a picture of one display to the provider the thread uses, the same one that already sees your prompts.
- **It never touches TruHub.** Agents can't click TruHub's windows or type while TruHub is in front, so they can't answer their own permission prompts. TruHub open in a web browser isn't protected this way.
- **Bots never get it.** Only your own threads can use desktop control, from any device you drive them from.
- **Multiple displays.** The agent picks a display. Coordinates are relative to the screenshot it took of that display.
