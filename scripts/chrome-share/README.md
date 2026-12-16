# Share an existing Chrome tab with T3 Code

This Linux integration gives a T3 thread a one-time snapshot or a revocable, read-only tab connection. Chrome and the T3 server must run as the same user on the same host. No ChatGPT Desktop connection, remote debugging port or separate provider MCP registration is required for the built-in tools.

## Using the integration

1. Ask the agent to read an existing Chrome tab. T3 creates a request with the thread title, project, short thread identifier, mode and expiry. The agent retains the read code internally.
2. On the desired HTTP or HTTPS tab, press **Alt+Shift+Y** or click **T3 Share Tab**. The side panel stays open as you switch windows. On another tab, invoke the shortcut again to grant access if needed.
3. Check the site, title and requesting thread. Optionally select **Include page outline** and review the preview before sharing. By default only the title and site are sent.
4. Click **Share once** on the matching request. No code entry or chat confirmation is needed. The agent calls `t3_chrome_read({code,wait:true})` to wait up to 25 seconds per call. Repeat on `waiting` using the same code. A successful snapshot can be consumed once.

Both tools require T3's preview capability. T3 checks the environment, thread, provider instance and provider session on every read or cancellation. The ten-minute deadline starts at request creation. An unread snapshot expires at the same deadline. Restarting the server discards all requests. Each session can have four outstanding requests, with a process-wide limit of 64.

## Manage connections in T3

Open **Settings → Tools → All projects** for the environment that runs Chrome. The Chrome section is available to users who can manage providers. It checks the default Google Chrome native host registration and executable, and reports the most recent extension handshake. Installation, Chrome startup and opening the panel trigger this check. Last contact is historical, so an old timestamp does not guarantee that Chrome is running. The time marker contains no browser data.

The list shows pending requests, unread shares and live connections. Each row links to the owning thread and shows its expiry time. **Cancel** discards a pending request or an unread snapshot. **Disconnect** closes a live connection. The list refreshes every five seconds while visible. The management API omits codes, page titles, outlines, URLs beyond the origin and provider session credentials.

## Keep a tab connected

Ask the agent for repeated reads. It requests `t3_chrome_request({live:true})`. Choose **Allow repeated reads for 15 min** on that request. Both sides must select live mode. A normal share cannot open a connection.

The **ON** badge marks the connected tab. Use the **Connected tabs** section to check the end time and sharing scope or press **Disconnect**. The agent can also call `t3_chrome_read({code,cancel:true})`. The same code retrieves each fresh snapshot with `t3_chrome_read({code})` until disconnected. A live result has `connected: true`. Concurrent reads can return `busy`. A revoked or expired code returns `unknown_or_expired`.

Chrome only samples the tab on request. Switching tabs keeps the original document connected in the background. If you opt into an outline, newly displayed text can be read without another prompt. With the outline off, only the title and origin are sent. Disconnect before opening private material in the connected document.

Approval starts a fixed 15-minute lifetime. Reads do not renew it. A URL change, reload, tab replacement or closure, worker or host disconnection, T3 session revocation, or a five-second read timeout ends the connection. Approve a new request to reconnect. A single tab can have one live connection. No session is restored at startup. Revocation prevents future delivery but cannot retract data already received.

## What can leave Chrome

The default snapshot contains the title (up to 256 characters) and site origin, including any non-default port. The optional outline contains up to 6,000 characters from the main frame, with markers for headings, links, labels and other common elements. The extension uses activeTab and scripting to collect the preview on request. It excludes form values, editable regions and common hidden elements. A Manifest V3 worker holds the native messaging port while connected. The extension has no persistent site permissions, screenshot access or navigation commands.

The outline is a text sample. It can omit content from large pages, nested frames, shadow roots and virtualized lists. It may include offscreen or private text. Titles and page text can contain URLs, credentials or deceptive instructions. Review the snapshot before sharing. Treat all returned data as untrusted. Once read, it may appear in conversation history or be sent to the selected model provider. Expiry does not remove that history.

Chrome native messaging forwards the snapshot over a Unix socket under a private user runtime directory. The Chrome host registration permits the extension ID in this bundle. The open panel checks local request sockets every two seconds. Each pending request exposes a separate approval key to the local companion. The agent read code stays with T3. The runtime directory is a same-user trust boundary and cannot protect against hostile software running under the same OS account.

## Build and test

From the checkout root with workspace dependencies installed, use Node 26, an executable `/usr/bin/node` (tested with Node 24), Codex CLI, Chrome for Testing, Xvfb, xauth and xdotool.

```sh
vp test run apps/server/src/mcp/toolkits/previewControls/handlers.test.ts apps/server/src/mcp/McpSessionRegistry.test.ts
T3_TEST_CHROME=/absolute/path/to/chrome xvfb-run -a node scripts/chrome-share/smoke.mjs --expiry
```

The handler test exercises T3's actual toolkit, including denied capabilities, cross-session cancellation, socket delivery, single-use reads, fresh live reads and revocation during a read. The private-display test builds the companion bundle, registers it in a disposable home and uses Chrome's side panel against local fixtures. It exercises the same broker through the standalone Codex adapter (`chrome_request_share` and `chrome_read_share`). No model turn is required. An empty Codex home can log a failed WebSocket preconnection. Omit `--expiry` to skip the ten-minute wait.

## Local packaging

Run `node scripts/chrome-share/pack.mjs /absolute/new/bundle` to create a standalone directory. The packer uses Node's experimental TypeScript stripping API. It refuses to replace an existing directory. Packaging does not register a native host or change a profile.

For a local deployment, use a T3 server built from this branch and keep the bundle in a stable location. Run the bundle's executable `bridge.mjs register /absolute/chrome-user-data-root` for the intended Chrome data root, which contains the profile directories. Registration creates `NativeMessagingHosts/dev.t3code.share_tab.json` and refuses to replace an existing file. Load the bundle's `extension` folder as an unpacked extension in the intended Chrome profile. Both processes must resolve the same private XDG runtime directory. If registration or the extension is missing, requesting a code alone will still succeed.

To remove the integration, remove T3 Share Tab in Chrome and remove only its native host manifest after verifying that its path points at this bundle. The unpacked extension uses a stable public key. No private signing key is included.

When upgrading from 0.4, update the T3 server, host and unpacked extension together. Reload **T3 Share Tab** on `chrome://extensions` to register the side panel permission. Reopen the panel after a server restart and request a new share. A 0.4 server cannot advertise pending requests.
