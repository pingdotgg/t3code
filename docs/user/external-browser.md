# Use your own browser

Agents can open pages in a browser you already use, instead of the [built-in browser](./browser.md). The page loads with that browser's sign-ins and extensions in a tab you can see. Chrome and other Chromium browsers (Edge, Brave, Arc), Firefox (and Zen), and Safari are supported through the T3 Code extension.

Agent tabs are tabs the agent opened. It cannot see or touch your other tabs.

## Install the extension

Open **Settings → Browser → Connect your browser**, choose **Install extension**, and pick your browser. Your environment ships the extension, so it always matches the server you run.

- **Browser on the same machine as the environment**: T3 Code unpacks the extension and shows the folder and the steps below.
- **Browser on another machine**: T3 Code shows a command to run there. It downloads the extension into `~/.t3/browser-extension/<browser>` and prints the same steps. There is also a link to the `.zip`.

Then load it:

- **Chromium**: open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked**, and pick the folder. After an update, press the extension's reload button.
- **Firefox**: open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and pick `manifest.json` in the folder. Firefox forgets a temporary add-on when it quits, so load it again after a restart.
- **Safari**: Safari runs an extension only from inside an app, which Xcode builds. Run `xcrun safari-web-extension-converter <folder> --macos-only --app-name "T3 Code for Safari"`, run the Xcode project it opens, allow unsigned extensions in Safari's **Develop** menu, and turn the extension on in **Settings → Extensions**.

## Pair it with an environment

Click the T3 Code icon in the browser's toolbar, then either:

- open T3 Code in that browser and choose **Pair with the T3 Code tab that is open**, or
- choose **Copy pairing link** in **Settings → Browser** and paste the link into the popup. A link works once.

A paired browser appears under **Connect your browser** with its name, browser, and system. Pairing lets the browser serve agent tabs and nothing else: it cannot read your threads or change settings.

Turn on **Prefer your own browser** to have agents use a connected browser whenever there is one. Otherwise an agent uses it when you ask it to.

## Approve sites

The first time an agent wants to open a site in your browser, T3 Code asks. **Allow** lets the thread use that site; **Deny** refuses it. You can answer above the composer in the thread, in the extension's popup, or in the mobile app, so an agent is not left waiting while you are away from your desk.

An agent can never open T3 Code itself in your browser. A browser on a different machine than the environment also does not open pages on its own local network, such as `localhost`, for an agent, and pages in an agent tab cannot reach that network either.

Safari cannot enforce that second part, so it works only with T3 Code running on the same computer, paired through its `localhost` address. For any other environment the popup shows **Not available**, and agents are told why.

## Good to know

- Agent tabs last until the browser quits. After a restart the agent opens a new one, and sites you allowed for a thread are asked about again; **Always allow** answers are kept.
- In Firefox and Safari a snapshot includes a picture only while the agent's tab is the one in front. Otherwise the agent still gets the page's text and structure.

## Disconnect

- **A thread**: choose **Use built-in preview** in the thread's Browser panel to return the thread to the built-in browser. The mobile app offers it when the thread's browser goes offline.
- **A browser**: choose **Revoke** next to it in **Settings → Browser**, or remove the environment in the extension's popup. Paired browsers are also listed in **Settings → Sharing & access**, marked **Browser extension**.
