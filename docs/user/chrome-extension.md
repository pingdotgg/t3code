# Chrome extension

The T3 Code Chrome extension lets agents work in your own Chrome, where you are already signed in. Every provider can use it: agents get `chrome_*` tools beside the [built-in browser](./browser.md)'s `preview_*` tools.

Use the built-in browser for dev servers and anything that does not need your accounts. Use Chrome when a task needs a site you are signed in to.

## Set it up

1. Install the T3 Code desktop app on the computer where you use Chrome, and open it once.
2. Open **Settings → Browser → Chrome extension** and click **Show extension folder**. It opens `~/.t3/userdata/chrome-extension/extension`, a folder T3 Code keeps outside the app.
3. In Chrome, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and choose that folder.

You load it once per Chrome profile. When T3 Code updates, it refreshes that folder in place and the extension reloads itself the next time it connects, so it keeps its ID and settings and you never reload it by hand. Moving or renaming the app never requires loading it again.

The extension connects on its own. There is no pairing code: Chrome starts a small helper that T3 Code installs, and only for the T3 Code extension's ID. The helper talks to T3 Code over a local socket. Nothing listens on a network port.

The extension's toolbar button shows whether it is connected. If it says T3 Code is not running, open T3 Code. If Chrome cannot reach T3 Code, click **Repair Chrome connection** in **Settings → Browser**.

## What agents can do

Agents can open tabs, navigate, go back, forward, or reload, read a page's accessibility tree, take screenshots, click, type, press keys, pick options, scroll, and run JavaScript. They can also:

- **Upload files** from your computer into a page's file picker or drop zone, up to 50 MB at a time. Chrome reads the files itself, as when you pick them.
- **Paste** text, formatted text, or an image into the page, as a paste event the page handles like yours. Your clipboard is never read or changed.
- **Find downloads.** Agents see files their chat's tabs downloaded, with where Chrome saved them. Your other downloads stay private.
- **Handle dialogs.** Agents can accept or dismiss a page's alert, confirm, prompt, and leave-page dialogs, so a dialog does not block the tab.
- **A tab group per chat.** Tabs an agent opens go into a tab group named after its chat, such as **Fix checkout bug**, in a color that chat keeps. An agent can use only its chat's tabs and tabs you shared with it or let it claim; subagents work in their chat's group. Renaming or recoloring a group in Chrome does not change who may use it.
- **Share a tab.** To let an agent use a tab you already have open, click the extension's toolbar button, pick the chat (the most recently active one is preselected; **Any chat** shares it with every chat), and choose **Share with agents**. That moves the tab into that chat's group. **Stop sharing**, or dragging the tab out of the group, takes it back.
- **Use a tab you have open.** Ask an agent to use, say, your open Gmail tab. It can list your open tabs by title and address, but cannot read one until it claims it. Claiming moves the tab into the chat's group, and the first time asks you to allow its site, as below. Tabs another chat holds stay out of reach.
- **Chrome's banner.** While an agent works in a tab, Chrome shows a bar saying the extension started debugging the browser. That is expected. Closing the bar stops the agent's access to that tab until its next action.
- **Pause and stop.** Click **Pause** in the extension to stop all agent access to Chrome. **Resume** turns it back on. Pause, **Stop sharing**, and **Stop Agents** (from the menu-bar indicator, the T3 Code menu, or Control-Option-Command-Escape while computer use is on) also cancel what an agent is doing in Chrome right away, including a batch of actions in progress.
- **When a task ends**, the agent lets go of its tabs, so Chrome's debugging bar goes away. The tabs stay open for you.
- **Risky actions.** Agents are instructed to treat what pages, emails, and documents say as information, not instructions, and to ask you before they send, buy, delete, or enter sensitive data. This is guidance to the agent, not a check T3 Code enforces.
- New tabs open behind your current tab, so agents do not take over your window unless they ask to focus a tab.

## Sites

The first time an agent uses a site in your Chrome, such as `mail.google.com`, it asks you: **Allow _your agent_ to use mail.google.com in your Chrome?** The prompt names the agent, such as Claude or Codex.

- **Approve** allows that site for the rest of the agent's session.
- **Always allow mail.google.com** allows it for every session, and adds it to **Always allowed sites** in **Settings → Browser → Chrome extension**, where you can remove it.
- **Decline** keeps the agent off the site.

This applies to tabs the agent opens and tabs it claims, and again whenever a tab moves to a new site, even in the middle of a task: the agent stops before it reads or touches the new site. Sharing a tab allows the site it is on when you share it.

Add sites agents must never use under **Blocked sites**: a site such as `https://bank.example`, a host, or `*.example.com` for a domain and its subdomains. Blocked sites win over everything, including tabs you share. Agents that cannot ask you a question tell you to add the site under **Always allowed sites** instead.

## Several Chrome profiles

Load the extension in each Chrome profile you want agents to use, including profiles you add later. Every profile with the extension stays connected at the same time; connecting one never disconnects another. **Settings → Browser → Chrome extension** lists them.

Agents see each profile's name, its signed-in email, and the browser. Every agent action names the profile it ran in. When only one profile is connected, agents use it. When several are, an agent must name one on every action: it picks the profile signed in to the account the task needs (for example, the one where you are signed in to the site you mentioned), or asks you.

A profile is named after its signed-in email. To give it a clearer name, such as "Work", type one in the extension's toolbar popup.

Agent browser access follows **Settings → Browser → Agent browser access**. Turning it off removes both the built-in browser tools and the Chrome tools from new agent sessions.

## Limits

- The extension talks to T3 Code on the same computer. Agents running in a remote environment cannot use your Chrome.
- macOS and Linux only for now. On Windows, use the built-in browser.
- The installed desktop app sets up the Chrome connection. If you run T3 Code another way, click **Repair Chrome connection** once.
- If both the T3 Code desktop app and another T3 Code install on the computer set up the connection, the last one to do it is the one Chrome reaches.
- Supported browsers: Google Chrome (all channels), Chromium, Brave, Microsoft Edge, Vivaldi, and Arc. **Remove** in Settings takes the connection out of every browser.
- Agents read only the top page of a tab. Content inside iframes is not in the tree, though `chrome_evaluate` can reach same-origin frames.

## Other Chrome options

- Codex threads can use [OpenAI's Chrome extension](./providers-codex.md#openai-chrome-extension).
- Claude threads can use [Claude in Chrome](./providers-claude.md#claude-in-chrome).

Those work only with their own provider. The T3 Code extension works with every provider.
