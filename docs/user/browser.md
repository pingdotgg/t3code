# Built-in browser

Open **Browser** in the right panel or select a dev server in **Servers**. Use the toolbar to pick an element, annotate a region for your prompt or record a flow. Set viewport, recording options, default profile and link handling in **Settings → Browser**.

Web and mobile stream tabs from the [host](./remote-access.md#browser-host-setup). Streamed tabs can't use your device's passkeys. On desktop, [forward remote ports](./remote-access.md#browser-on-a-remote-environment) to use your own browser.

## Agent browser access

**Settings → Browser → Agent browser access** applies to the next agent session for the environment or project. Turning it off leaves explicit [Claude in Chrome](./providers-claude.md#claude-in-chrome) settings intact. Choose **Take control** before interacting with an agent's tab, then release it to resume.

### Test passkeys

Test passkeys are off by default. Use a disposable account. Chromium answers passkey prompts automatically in a fresh incognito tab. The keys disappear when you close the tab or the renderer crashes. The site can retain the registration.

1. Enable test passkeys for one origin. Set `T3CODE_TEST_PASSKEY_ORIGIN=http://localhost:5173` on the server or in [`service.env`](./background-service.md#configure-the-service-environment) and restart the server. Use a hostname with HTTPS or `localhost` with HTTP. Leave out paths, queries and fragments.
2. Ask your agent to call `preview_open({ url: "http://localhost:5173", testPasskeys: true })` with the matching origin. Register and sign in within that tab. Use the returned `tabId` for subsequent `preview_open` calls.
3. Check `preview_status` for `testPasskeys: true`. Close the tab when done.

Test tabs block popups and cross-origin documents, including redirects to another port. They bypass service workers and disable the HTTP cache.

## Import browser sessions

Close the source browser. In desktop **Settings → Browser → Browser profiles → Add profile**, choose **Import from** and approve any keyring prompt. This copies cookies once. Some sites require another sign-in. Check agent access before importing signed-in sessions.

- **macOS (Safari)**: Requires temporary **Full Disk Access** (grant in System Settings, quit/reopen T3 Code if macOS requires it, then reopen the import wizard). You can revoke Full Disk Access afterward.
- **Windows**: Supports Firefox, Zen, and Helium profiles using standard encryption. Other Chromium browsers use app-bound encryption and cannot be imported.
- Partitioned cookies are skipped on all platforms. Administrators can disable cookie import via [managed policy](./managed-policy.md#other-capabilities).

## Default browser on macOS

Select T3 Code in **System Settings → Desktop & Dock → Default web browser**. Switch back there too. Links open in the active browser panel or a new no-project thread.
