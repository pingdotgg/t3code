# Share one Chrome tab with a T3 Codex thread

This Linux prototype demonstrates an independent, one-time transfer from an existing Chrome tab to a Codex MCP tool. It runs locally and leaves the OpenAI browser plugin alone. No T3 settings or permanent browser profiles are changed by the smoke test.

## Reproduce the test

Install workspace dependencies with `vp i`. Use Node 26, an executable `/usr/bin/node`, Codex CLI, Chrome for Testing, Xvfb, xauth and xdotool. Run from the repository root with the path to a local Chrome for Testing build.

```sh
T3_TEST_CHROME=/absolute/path/to/chrome xvfb-run -a node scripts/chrome-share/smoke.mjs --expiry
```

Omit `--expiry` for the shorter run. The script requires the private display created by xvfb-run. It creates a temporary home and profile, registers the native host there, and opens two fixture tabs. T3's MCP config reader validates the temporary registration. T3's launch helper supplies the arguments for a real Codex app server. The test starts an ephemeral thread and calls its MCP tools directly. No model turn or Desktop login is required. Codex can log a failed Responses WebSocket preconnection in this empty home.

The test uses the popup shortcut on the isolated display. It checks pending reads, a wrong code, the foreground tab's exact metadata, a duplicate read, a concurrent pending request and a Chrome internal page. The optional last check waits for a real request to expire. The fixture includes a private path, query, fragment and body so extra fields fail the assertion.

## How sharing works

1. The agent calls `chrome_request_share` and shows the returned code to the user. The request expires after 120 seconds, including any time spent waiting to read it.
2. The user opens **T3 Share Tab** on the desired HTTP or HTTPS tab with **Alt+Shift+Y**, verifies the site and title, enters the code and presses **Share once**. The popup uses only `activeTab` and `nativeMessaging`. It has no background worker.
3. Chrome launches the registered native host. The host forwards the approved snapshot to a private Unix socket for that code. The bridge keeps at most four pending requests in memory per process.
4. The agent calls `chrome_read_share` with the same code. A successful read consumes the result. Other results are `waiting` and `unknown_or_expired`.

The site includes the scheme, host and non-default port. A title can contain personal information or misleading instructions. Review it before sharing and treat both fields as untrusted. The bridge never requests screenshots, cookies, page text or navigation permissions. Chrome and the agent must share a private runtime directory under the same Linux account. The pairing code routes a request. It does not authenticate a particular T3 project or isolate the response from other software running as the same OS user.

## Scope

The test uses the fork's config reader and launcher with a temporary Codex configuration. The installed T3 UI, live provider sessions, normal Chrome profiles and packaged extension distribution are outside this test. The host manifest points at the executable bridge in this worktree. The extension key is public and stabilizes its unpacked ID. No signing key is stored. Keep this prototype in the disposable profile until the user has chosen to install it.
