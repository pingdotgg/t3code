# Share an existing Chrome tab with T3 Code

This Linux integration gives a T3 thread a single, user-reviewed snapshot. Chrome and the T3 server must run as the same user on the same host. No ChatGPT Desktop connection, remote debugging port or separate provider MCP registration is required for the built-in tools.

## Using the integration

1. Ask the agent to read an existing Chrome tab. The agent calls `t3_chrome_request` and shows a 12-character code. Use only a code from your own conversation.
2. In the desired HTTP or HTTPS tab press **Alt+Shift+Y** or open **T3 Share Tab**. Check the title and site and enter the code.
3. Optionally select **Include a page outline**. Review all the preview text, including anything below the fold. Leave it unchecked to send only the title and site.
4. Choose **Share once** and tell the agent. The agent calls `t3_chrome_read` with the code. Only a single successful read is possible. Closing the popup before sending leaves the request pending. The agent can discard it with `cancel: true`.

Both tools require T3's preview capability. T3 checks the environment, thread, provider instance and provider session on every read or cancellation. The two-minute deadline starts at request creation. An unread snapshot expires at the same deadline. Restarting the server discards all requests. Each session can have four outstanding requests, with a process-wide limit of 64.

## What can leave Chrome

The default snapshot contains the title (up to 256 characters) and site origin, including any non-default port. The optional outline contains up to 6,000 characters from the main frame, with markers for headings, links, labels and other common elements. The extension uses activeTab and scripting to collect the preview on request. It excludes form values, editable regions and common hidden elements. It has no background worker, persistent site permissions, screenshot access or navigation commands.

The outline is a text sample. It can omit content from large pages, nested frames, shadow roots and virtualized lists. It may include offscreen or private text. Titles and page text can contain URLs, credentials or deceptive instructions. Review the snapshot before sharing. Treat all returned data as untrusted. Once read, it may appear in conversation history or be sent to the selected model provider. Expiry does not remove that history.

Chrome native messaging forwards the snapshot over a Unix socket under a private user runtime directory. The Chrome host registration permits the extension ID in this bundle. A code is a routing token and cannot protect against hostile software running under the same OS account.

## Build and test

From the checkout root with workspace dependencies installed, use Node 26, an executable `/usr/bin/node` (tested with Node 24), Codex CLI, Chrome for Testing, Xvfb, xauth and xdotool.

```sh
vp test run apps/server/src/mcp/toolkits/previewControls/handlers.test.ts
T3_TEST_CHROME=/absolute/path/to/chrome xvfb-run -a node scripts/chrome-share/smoke.mjs --expiry
```

The handler test exercises T3's actual toolkit, including denied capabilities, cross-session cancellation, socket delivery, single-use reads and revocation. The private-display test builds the companion bundle, registers it in a disposable home and uses Chrome's popup against local fixtures. It exercises the same broker through the standalone Codex adapter (`chrome_request_share` and `chrome_read_share`). No model turn is required. An empty Codex home can log a failed WebSocket preconnection. Omit `--expiry` to skip the two-minute wait.

## Local packaging

Run `node scripts/chrome-share/pack.mjs /absolute/new/bundle` to create a standalone directory. The packer uses Node's experimental TypeScript stripping API. It refuses to replace an existing directory. Packaging does not register a native host or change a profile.

For a local deployment, use a T3 server built from this branch and keep the bundle in a stable location. Run the bundle's executable `bridge.mjs register /absolute/chrome-user-data-root` for the intended Chrome data root, which contains the profile directories. Registration creates `NativeMessagingHosts/dev.t3code.share_tab.json` and refuses to replace an existing file. Load the bundle's `extension` folder as an unpacked extension in the intended Chrome profile. Both processes must resolve the same private XDG runtime directory. If registration or the extension is missing, requesting a code alone will still succeed.

To remove the integration, remove T3 Share Tab in Chrome and remove only its native host manifest after verifying that its path points at this bundle. The unpacked extension uses a stable public key. No private signing key is included.
