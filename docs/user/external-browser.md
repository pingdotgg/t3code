# Use your own browser

Agents can open pages in a browser you already use, instead of the [built-in browser](./browser.md). The page loads with that browser's sign-ins and extensions in a tab you can see. Chrome and other Chromium browsers (Edge, Brave, Arc), Firefox (and Zen), and Safari are supported through the T3 Code extension.

Agent tabs are tabs the agent opened, and tabs you [hand over](#hand-one-of-your-tabs-to-an-agent). It cannot see or touch your other tabs.

## Install the extension

Open **Settings → Control → Browser**. **Your browsers** offers **Install extension** next to each browser on this computer; for any other browser, open **Other ways to pair**, pick the environment, choose **Install extension**, and pick your browser. Your environment ships the extension, so it always matches the server you run.

- **Browser on the same machine as the environment**: T3 Code unpacks the extension and shows the folder and the steps below.
- **Browser on another machine**: T3 Code shows a command to run there. It downloads the extension into `~/.t3/browser-extension/<browser>` and prints the same steps. There is also a link to the `.zip`.

Then load it:

- **Chromium**: open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked**, and pick the folder.
- **Firefox**: open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and pick `manifest.json` in the folder. Firefox forgets a temporary add-on when it quits, so load it again after a restart.
- **Safari**: the T3 Code desktop app for Mac carries the extension. Open Safari's **Settings → Extensions** and turn on **T3 Code**. If it is not listed, quit and reopen T3 Code once.
  - On a Mac without the desktop app, Safari runs the extension only from inside an app, which Xcode builds. Run `xcrun safari-web-extension-converter <folder> --macos-only --app-name "T3 Code for Safari"`, run the Xcode project it opens, allow unsigned extensions in Safari's **Develop** menu, and turn the extension on in **Settings → Extensions**.

On the same computer as the environment, the extension updates itself after T3 Code updates: T3 Code keeps the folder current and the extension reloads from it the next time it connects. The desktop app's Safari extension updates with the app. For a browser on another computer, run the install again after an update, then press the extension's reload button.

## Pair it with an environment

**Settings → Control → Browser → Your browsers** lists each of your browsers once, with the environments it is connected to. In the desktop app that includes every browser on this computer, and **Set up** pairs one. It asks first which environments to pair with: besides this computer, it can pair the browser with your other environments in one go, wherever you may share access. For an environment where you may not, ask its owner for a pairing link and paste it in the popup. **Manage** on a browser that is already connected does the same for the rest; for a browser on another machine it offers a pairing link per environment instead.

Otherwise, open **Other ways to pair**, pick the environment, and pair it in any of these ways:

- Open T3 Code in that browser on the computer T3 Code runs on, and the extension pairs on its own. In the web app, **Pair a browser** opens a link that pairs your default browser the same way. For a T3 Code on another machine, click the T3 Code icon in the browser's toolbar and choose **Pair** to confirm.
- Click the T3 Code icon in the browser's toolbar, open T3 Code in that browser, and choose **Pair with the T3 Code tab that is open**.
- Choose **Copy pairing link**, click the T3 Code icon in the browser's toolbar, and paste the link into the popup. A link works once.

A paired browser appears under **Your browsers**; a browser on another machine shows with the name you gave it. Two profiles of one browser that each have the extension are listed separately. Pairing lets the browser serve agent tabs and nothing else: it cannot read your threads or change settings.

Agents tell your browsers apart by name, so you can ask for one ("use Helium"). T3 Code names a browser on the same computer after its app. If the name is wrong, or the browser runs on another machine, set it under **Name this browser** in the popup.

Turn on **Prefer your own browser** to have agents use a connected browser whenever there is one. Otherwise an agent uses it when you ask it to.

## See what the agent is doing, and take a tab back

Every agent tab shows a small **T3 Code agent** badge in the bottom corner of the page, with the environment's name and what the agent is doing there, and a coloured frame round the page while an agent drives it. The agent never sees either: it is left out of its screenshots and of what it reads of the page.

**Take back** on the badge, or next to the tab in the extension's popup, ends the agent's control of that tab. The tab stays open as your own, and the agent is told you took it and has to open a new one if it still needs a page. To give it to an agent again, hand it over.

## When the agent needs you

An agent that reaches a sign-in, a CAPTCHA, a two-factor prompt or a payment can hand the tab to you. The badge changes to **The agent needs you** with what it asks for, the thread shows **Waiting for you**, and the agent does nothing in that tab, and reads nothing of it, until you choose **Hand back** on the badge. **Take back** is still there if you would rather keep the tab.

## Watch from T3 Code

While a thread uses your browser, its Browser panel in T3 Code shows the agent's tab as it is now. It is for watching only: nothing you click or type there reaches the tab. Your browser captures the tab only while that panel is open and visible, or while an agent records it, and sends nothing while the agent has handed the tab to you. The picture stops while another tab of that window is in front. In Chrome and other Chromium browsers, watching keeps the browser's "started debugging" bar on the tab.

## Hand one of your tabs to an agent

To let an agent work in a page you already have open, with what you have typed and where you are signed in, open the extension's popup on that tab and choose **Hand this tab to an agent** under the environment. The badge appears and reads **Waiting for an agent**. Then ask an agent in that environment to use the tab: the first thread that does keeps it, and no other thread can reach it.

- The agent may use the site the tab was showing without asking you. Any other site follows [Approve sites](#approve-sites).
- The button is offered only for an ordinary web page that the environment's agents could have opened themselves: not T3 Code, not a browser page, and not a page on your local network while that switch is off.
- The tab stays yours. **Take back** returns it at any time, and an agent that closes it only lets go of it. Closing the tab yourself ends it for the agent too.
- While the local network switch is off for the environment, a handed tab is kept off your local network like any agent tab, so a page in it that loads from that network is stopped.

## Approve sites

On a supervised thread, the first time an agent wants to open a site in your browser, T3 Code asks. **Allow** lets the thread use that site; **Deny** refuses it. You can answer above the composer in the thread, in the extension's popup, or in the mobile app, so an agent is not left waiting while you are away from your desk. If the agent stopped waiting before you answered, your answer counts the next time it tries that site.

A thread with full access is not asked about: its agent opens public sites in your browser without asking. Your local network still follows the switch below.

To take back an **Always allow** answer, open the extension's popup, open **Sites always allowed** under the environment, and remove the site there.

An agent can never open T3 Code itself in your browser.

## Your local network

Each environment in the popup has a switch, **Agents can reach this computer's local network**. It decides whether that environment's agents may open pages on the browser's own machine and network: `localhost`, private addresses, names such as `printer.local`, and your tailnet.

- It starts **on** when you paired through a `localhost` address, where T3 Code runs on the same computer as the browser.
- It starts **off** for everything else. Turn it on only for an environment you trust with that network.
- If you reach a remote environment through a forwarded port (`ssh -L`), it looks local and the switch starts on. Turn it off: the agent's `localhost` is not this computer's.
- An agent on another machine opens pages from your browser, so it reaches the sites your browser can reach. `localhost` in its tabs is this computer, not the agent's machine, and only while the switch is on.

Changing the switch closes that environment's agent tabs.

While it is off, an agent tab cannot load those addresses, and neither can the pages in it. An address can also look public and still lead to your network. The browser cannot refuse that request before it is sent, so the extension checks where each answer came from and, if it came from your network, stops the tab: it goes blank, and the agent is told to close it and open another. The request itself was already made.

If the browser sends its traffic through a proxy on this computer or network, every answer appears to come from the proxy, and agent tabs are stopped until you turn the switch on.

Safari has neither protection, so it serves an environment only while the switch is on. Otherwise the popup shows **Not available**, and agents are told why.

## Good to know

- A paired browser that is closed shows as **Paired · not running**. Agents asked to use it tell you to open it rather than start it themselves.
- Safari support is in beta. Safari puts the extension to sleep when it is idle, and it reconnects about once a minute, so an agent's first step in Safari can wait up to a minute.
- Agent tabs last until the browser quits. After a restart the agent opens a new one, and sites you allowed for a thread are asked about again; **Always allow** answers are kept.
- An agent can record a proof video of its tab, as in the built-in browser. In Firefox and Safari the video has about two frames a second, and Safari records nothing while another tab is in front.
- In Safari a snapshot has a picture only while the agent's tab is in front of its window. Otherwise the agent still gets the page's text and structure.
- In Firefox and Safari, an agent tab shows no `alert`, `confirm` or `prompt` dialog: the page gets the agent's answer, or a dismissal, at once, and the agent sees what was asked. While the agent has handed you the tab, dialogs appear as usual.
- In Chromium browsers, a page size or color scheme the agent sets keeps the "started debugging" bar on the tab until the agent resets it. Your window keeps its size.
- An environment you connect to over SSH or T3 Connect cannot be paired yet. Connect to it at an address the browser can reach, such as its Tailscale address.
- Pairing an environment again from a different address is refused while the old pairing exists. Remove the environment in the popup first.

## Disconnect

- **A thread**: choose **Use built-in preview** in the thread's Browser panel to return the thread to the built-in browser. The mobile app offers it on any thread that uses one of your browsers.
- **A browser**: choose **Manage** next to it in **Settings → Control → Browser**, then **Disconnect** next to an environment. Paired browsers are also listed in **Settings → Sharing & access**, marked **Browser extension**. A browser you disconnect does not pair again on its own, even when it opens T3 Code: pair it again from **Settings → Control → Browser** or its popup. **Remove** in the extension's popup is remembered the same way for T3 Code on this computer. It only makes the browser forget the environment: its pairing stays listed in **Settings → Sharing & access**, and threads that use it show the browser as offline, until you revoke it there or its access runs out.
