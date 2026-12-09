# Computer use

Computer use lets agents read and control apps on your Mac, such as Notes, Finder, Xcode, or a design tool. Every provider can use it: agents get `computer_*` tools beside the [built-in browser](./browser.md) and the [Chrome extension](./chrome-extension.md).

Use the browser tools for websites. Use computer use for Mac apps that have no other way in.

## Turn it on

Computer use is off until you turn it on, and it works only in the T3 Code desktop app on macOS.

1. Open **Settings → Computer use** and turn on **Agent computer use**. Projects can turn it off or on for themselves.
2. Under **Mac permissions**, click **Open Accessibility** and turn on T3 Code in the list. If T3 Code is not listed, drag it in from the small window that opens.
3. Click **Open Screen Recording** and do the same. Agents can work without it, but they cannot see a window.

macOS remembers these permissions for the installed app, including after updates signed with the same certificate.

Agents pick up the change when their session next starts.

## It works in the background

Agents act on an app without bringing it to the front. They never move your pointer, never type into the app you are using, and never take focus. You can keep working while an agent drives another app.

Agents press buttons and fill in fields through macOS accessibility, which apps support without being in front. When an app needs a click at a point, T3 Code sends the click to that app alone. Some apps ignore input they did not get from the real mouse or keyboard. When that happens, the agent sees that nothing changed and can try another way.

When an agent needs an app that is not running, it starts hidden in the background. Screenshots show only the window the agent works in, even when it is behind other windows. A window that is minimized or on another desktop cannot be seen.

Pasting uses your clipboard for a moment. T3 Code puts back what you had copied right after.

## Approving apps

The first time an agent uses an app in a session, T3 Code asks: **Allow _your agent_ to control Notes?** The prompt names the agent, such as Claude or Codex.

- **Approve** allows that app for the rest of the agent's session.
- **Always allow Notes** allows it for every session, and adds it to **Always allowed apps** in Settings, where you can remove it.
- **Decline** keeps the agent out of the app.

Claude and Codex threads show the question in the thread. Some other agents cannot ask. They tell you to add the app under **Always allowed apps** in Settings with **Allow an app**, which lists the apps that are running.

Some apps are never allowed, whatever you choose: Passwords, Keychain Access, password managers such as 1Password and Bitwarden, System Settings, and T3 Code itself. Terminal apps such as Terminal, iTerm and Ghostty can run any command, and so can Script Editor, Automator and Shortcuts through their shell actions. Agents cannot even ask for any of them until you turn on **Terminal apps** in Settings.

## See and stop it

While an agent acts in a Mac app or in your Chrome, or holds an app approved for its session, a violet pill shows in the menu bar. Click it to see which apps and Chrome profiles agents are controlling, and choose **Stop agents**.

You can also press **Control-Option-Command-Escape** from any app, even with no T3 Code window open, choose **Stop Agents** in the app menu, or click **Stop** in **Settings → Computer use**. Whatever agents are doing in your apps and in Chrome is cancelled, and every app allowed for a session asks again. Apps you always allow stay allowed.

## Limits

- macOS only, in the desktop app. The web app, mobile apps, and T3 Code on Linux or Windows do not offer it. Agents in a remote environment control the Mac their own server runs on, and only when that is a desktop app with computer use turned on. Work started from a linked environment paired below full access never gets computer use.
- Agents read one window at a time, through its accessibility tree. Apps that draw their own controls without accessibility, such as some games, show little to read.
- Dragging is sent to the app alone like other input, and many apps only accept a drag from the real mouse.
