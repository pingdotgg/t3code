# External Browser

Let an agent work in a browser on your computer. You can watch it work, take over when a site needs you, and hand control back in the same tab.

## Connect a browser

1. Install the T3 Code extension for your browser from **Settings → Control → Browser** or with a single command from your T3 Code server:
   - **Chrome / Chromium** (Chrome, Dia, Arc, Brave, Edge, Vivaldi): `curl -fsSL <your-t3-url>/api/preview/external/install.sh | sh`, then load `~/.t3/browser-extension` as an unpacked extension in `chrome://extensions`.
   - **Firefox / Zen**: `curl -fsSL <your-t3-url>/api/preview/external/install-firefox.sh | sh`, then load `~/.t3/browser-extension-firefox/manifest.json` from `about:debugging#/runtime/this-firefox` (or install the saved `.xpi`).
   - **Safari (macOS)**: `curl -fsSL <your-t3-url>/api/preview/external/install-safari.sh | sh` (with Xcode installed, this builds and opens `T3 Code for Safari.app`), enable **Allow Unsigned Extensions** in Safari's **Develop** menu, and turn on **T3 Code for Safari** in Safari's **Extensions** settings.
2. For a local environment, open T3 Code in that browser and select the detected environment from the extension. You can also choose **Pair link** in the extension and paste a pairing link from T3 Code.
3. For an environment reached through T3 Connect, choose **Sign in with T3 Connect** in the extension and select the environment you want to use.
4. Open your thread's **Browser** panel and select the connected browser, or turn on **Prefer external browser** in **Settings → Control → Browser** so new agent sessions use it by default.

Chrome shows a yellow debugging banner while the extension controls a tab. Dismissing the banner stops the debugging session.

## Control what the agent can open

In **Supervised** mode, approve a site's origin when prompted. You can allow it for the thread, always allow it, or deny it. An origin includes the site's scheme, hostname, and port, so another subdomain or port may ask for its own approval. You can also turn on **Auto** in the extension popup to approve origins automatically.

In **Full Access** mode, the agent can open allowed sites without asking for each origin. T3 Code's own pages and browser settings stay protected in both modes.

## Take over a tab

Choose **Take control** to pause the agent while you use the tab. When the agent asks you to sign in or complete two-factor authentication, enter your credentials and codes directly on the site. Select **Hand back** when the page is ready for the agent to continue.

To share a tab you already opened in your browser, open the extension while that tab is active and choose **Hand to agent** to hand it to a thread. The agent continues in that tab with its existing sign-in state.

## Use Incognito

Enable **Allow in Incognito** for the extension in Chrome's extension settings, then turn on **Incognito** in the T3 Code extension. New agent tabs open in an incognito window with its own sign-ins, and incognito tabs are excluded from cross-browser sync. Chrome clears the incognito session when you close all incognito windows.

## Multiple browsers and background sync

When more than one browser is connected on an unbound thread, the agent asks which browser to start instead of guessing. Active non-incognito thread tabs (URL and title) sync in the background through your T3 Code server so you can click **Continue** in another connected browser or switch browsers in the thread's **Browser** panel without losing your place.
