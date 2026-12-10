# Computer use

Let agents read and operate native macOS apps on the machine running your T3 Code environment while you keep working. It also works when you steer the agent from another computer or your phone: the apps run on the environment's machine, not on the device you are viewing the chat from.

## Turn it on

1. On a macOS environment, open **Settings → Devices → Computer use** and enable **Agent computer access**. Agents get the tools when their session next starts.
2. Choose which apps agents may use: enable **Allow all computer apps**, or list exact app names in **Allowed computer apps**. An empty list allows no apps.
3. Let the T3 Code app control your Mac in macOS **System Settings → Privacy & Security**. The list is **Accessibility** on macOS 26 and earlier, **Device Control and Data Access** on macOS 27.0 to 27.2, and **System & App Protection Override** on macOS 27.3 and later. T3 Code never grants or bypasses it for you. If you start the environment with the `t3` command in a terminal, grant it to that terminal app instead, since macOS counts the terminal as the app asking. On macOS 26 and later, also grant **Screen & System Audio Recording**, or agents may see only an app's menu bar; this does not turn on screen captures. If agents still report missing permission after a T3 Code update while System Settings shows it on, remove T3 Code from that list and add it again.

## What agents can do

Agents can open an allowed app, read its controls and menu bar, and act on them: press buttons, type, choose menu commands, scroll, and press keys and shortcuts. An agent can send up to 20 steps in one call. Each step aimed at a control checks that it is still the one the agent saw, and the batch stops at the first change it cannot account for. Typing or a key press with no control named goes to whatever has focus in the app, unless that is a password field.

Almost everything runs in the background. The app stays behind your windows, your pointer does not move, keys go only to the target app, and if an app brings itself to the front while opening, T3 Code tries to put your app back in front. A few things need the app in front:

- Some menu items are disabled while an app is in the background, such as Finder's New Folder.
- Shortcuts that act on a text selection, such as Select All, may do nothing.
- A rare control ignores background input. The agent can then use your real pointer only if the app is already in front and no other app's window covers the control; otherwise it asks you to bring the app forward.

The Apple menu and each app's Services menu stay out of reach, shortcuts included, because they act outside the allowed app.

## Screen captures

**Allow computer screen captures** is a separate switch and also needs macOS **Screen Recording** permission. With it, agents can see an allowed app's window, even when other windows cover it, and click positions in that image, for canvases, games and custom controls. Password fields are left out of text snapshots, but captures are not redacted, so complete logins yourself.

## Turning it off

Turning off **Agent computer access** stops further calls, including the remaining steps of one in progress. To revoke one app, turn off **Allow all computer apps** and remove the app from the list.

## Limits

- macOS only.
- The machine must stay awake and unlocked: while the screen is locked, apps report no windows.
- Key names follow the US keyboard layout; typed text works with any layout.
- These settings are not in the mobile apps yet; change them from the desktop app or the web.
- For websites, agents should use the [built-in browser](./browser.md) instead.
