# Built-in browser

T3 Code includes a built-in preview browser beside your conversation so you and your agents can inspect local dev servers, annotate UI issues, record flows, and test web apps without leaving the thread.

## Open and navigate

- Open the right panel in a thread and choose **Browser** (or click a running dev server in the thread's **Servers** list).
- **Local vs. remote**: On the desktop app, tabs for your local environment run natively. On web, mobile, or remote environments, tabs stream from the host's headless Chromium (~120 MB one-time download; see [Browser host setup](./remote-access.md#browser-host-setup)). On desktop, tabs you open for a remote environment can also load locally over the [preview tunnel](./remote-access.md#browser-on-a-remote-environment).
- **Find on page**: Press `mod+f` inside a desktop browser tab (or use its **⋮** menu if the page intercepts `mod+f`).
- **Default browser (macOS)**: You can set the desktop app as your [default web browser](./default-browser.md).
- **From the terminal**: On Linux hosts, pages that commands in a thread's terminal open, like sign-in links, can open as tabs here. On the desktop app this follows **Open links in** ([details](./terminal.md#links-that-open-a-browser)).

## Profiles, viewports, and settings

Configure defaults in **Settings → Browser**:

- **Browser profiles**: Maintain separate cookie/storage profiles and set a **Default browser profile**. Desktop users can copy signed-in cookies from Chrome, Safari, Firefox, Zen, or Helium ([Import browser sessions](./browser-import.md)).
- **Viewport, zoom & appearance**: Set **Default browser viewport** (fill, freeform, or phone/tablet presets with portrait/landscape rotation), **Default browser zoom**, and **Default browser appearance** (system/light/dark).
- **Links & search**: Configure **Open links in** and **Search engine**.

## Pin web apps in T4

In a thread, open **Browser** and choose the grid icon **Pinned apps**.
Enter an HTTPS address or use the current page. Check the exact address,
give the shortcut a name and choose **Pin app**. T4 leaves query strings
and fragments out of the saved address. Avoid links containing secrets
in the path.

Open a shortcut from a new tab or the grid. Select the unpin icon beside
it to remove it. Each machine and browser profile has its own shortcuts
on this device. Incognito tabs do not show them. Pinning does not grant
access to a website or change which browser tools agents can use.

## Share a website in the T4 Linux preview

Open **T4 Website Access** from the host's applications menu and choose
**Add website**. Select the project, name the site, enter an account label
and give the starting HTTPS page. Sign in using the separate window and
close it. Choose the narrowest access that lets the agent do the work.

- **Private** keeps the signed-in profile on this machine for you.
- **Only this page** shares the HTML of one exact page without running scripts.
- **Read pages on this site** lets agents load pages and follow ordinary
  links on that exact origin. Scripts run in a temporary browser. Only GET
  requests to that origin are allowed. Some sites change data even on GET
  requests. Only choose this option for trusted sites where all pages on
  that origin are safe to share.
- **Review form submissions** lets agents open pages on that origin and
  prepare standard HTML forms. Scripts stay off. The agent can follow links
  and make GET requests across the site, so use this only where those
  requests are safe. Each form submission needs your approval on the host.

**Keep Muse off** leaves access with the selected project's local agents.
With **Only this page** or **Read pages on this site**, you can separately
choose **Allow Muse**. This lets a request in the selected project send
up to 12,000 characters of visible text from the starting page to your
personal Muse. Muse may remember the content across chats. To request it,
put `site:reports` on the first line of a Muse message and your question
on the next line. This permission gives Muse no control of the browser.
It is unavailable for supervised forms.

In a top-level thread in the selected project on the host, ask a local
agent to open profile `site:reports` and take a snapshot. Replace
`reports` with your site name. In site mode the agent can follow a
same-tab link or navigate to a page on the same origin, then take another
snapshot. Sites requiring redirects, other origins, local storage tokens
or WebSockets may fail to load.

For a supervised form, ask the agent to fill in the fields and click the
submit button using the latest snapshot's references. The agent can type
text, choose options and toggle checkboxes. Edits stay on the host until
you check the account, destination and every field in the review window
and choose **Send once**. Choose **Cancel** to discard the draft. Closing
the window, running out of time or revoking access before approval also
cancels the request. The default review timeout is 15 seconds. Ask the
agent to use `timeoutMs=60000` for a minute to review.

Only standard URL-encoded GET and POST forms on the same origin work.
Use the private browser for credentials, uploads or forms that need scripts.
T4 does not follow redirects after submitting. Check the site before
retrying a submission if the response was interrupted. A draft expires
after two minutes without activity or when the turn ends.

To stop sharing, reopen **T4 Website Access** and choose **Revoke** for
that site. The browser stays signed in. Choose **Manage** for a private
profile to open it yourself, renew the sign-in, grant access again or
remove its local data. To end the session at the provider, sign out on
the site before removing the profile. Use a trusted host. Anyone with
unrestricted command access as the same OS user can access local profiles.

## Pick elements, annotate, and record

- **Element picker & annotations**: Pick elements or annotate regions on the page to attach them directly into the composer as inline context chips.
- **Screen recordings**: Record browser interactions directly from the tab toolbar. Configure **Browser recording frame rate**, **Show key presses in recordings**, and **Show mouse presses in recordings** in **Settings → Browser**.

## Agent browser access

Agents can open tabs, navigate, click, type, inspect accessibility snapshots, and take screenshots using T3 Code's `preview_*` tools.

- Toggle **Settings → Browser → Agent browser access** (per environment or project override; takes effect when the next agent session starts). When it is off, T3 Code also stops turning on [Claude in Chrome](./providers-claude.md#claude-in-chrome) automatically. Your own Claude in Chrome settings, such as `--chrome`, still apply.
- **Floating preview**: By default, agent-opened tabs float over chat, and closing the right panel floats its browser tab (**Settings → Browser → Auto-show floating preview**). Turn this off to open agent tabs in the right panel instead and to close the panel without a float.
- **Take control**: Click **Take control** before interacting with an agent's tab, and release control when you want the agent to resume.
