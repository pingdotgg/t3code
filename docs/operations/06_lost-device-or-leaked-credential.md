# Lost device or leaked credential

Use this runbook when a computer or phone that can reach mncode is lost or stolen, or when a token, key, webhook URL or pairing link may have leaked. The repository owner runs it. Reports from outside arrive through the [security policy](../../.github/SECURITY.md).

Revoke first and investigate second. Every step below can be repeated safely.

## Before anything happens

Any device that can publish a release, deploy the relay or open a full-scope session needs disk encryption and a screen lock that starts at once. On macOS:

```bash
fdesetup status                      # FileVault is On.
sysadminctl -screenLock status       # screenLock delay is immediate
```

Keep the OpenConnect recovery codes somewhere other than the device they recover.

## 1. Cut the device off from environments

Run this for every environment the device could reach, from a device you still hold.

- **A lost client (phone, browser, second computer).** In **Settings → Sharing & access**, revoke that client, or choose **Revoke others** to keep only the session you are using. From a shell: `mn auth session list`, then `mn auth session revoke <id>`.
- **Unused pairing links.** `mn auth pairing list`, then `mn auth pairing revoke <id>`. A link nobody has used yet still lets someone in.
- **OpenConnect devices.** First turn on **Require approval for new devices** in **Settings → Sharing & access**. Then run `mn auth connect-device list` and `mn auth connect-device revoke <code>`. Without the approval setting, a device still signed in to the account connects again by itself.
- **Linked environments and outside agents.** Revoke them in **Settings → Sharing & access**. They hold their own sessions.

A signed file URL already handed out works until it expires.

## 2. If the lost device ran an environment

The person holding it may have everything in its data directory, including the server's signing keys and the logins of its coding agents.

1. Unlink the environment from your OpenConnect account from another client. The relay stops reaching it.
2. On every other environment, forget and revoke the link to it.
3. Sign out or revoke each coding agent's login at its provider (OpenAI, Anthropic, GitHub, Cursor and so on), and revoke the machine's SSH keys and Git tokens.
4. If the machine comes back, or its data directory was copied, stop the server and move `server-signing-key.bin`, `mcp-oauth-signing-key.bin` and `asset-access-signing-key.bin` out of `<home>/userdata/secrets`. The next start creates new keys, which ends every session, MCP sign-in and file URL signed with the old ones. Pair your clients again.

## 3. Replace leaked credentials

| Leaked                               | Do this                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scheduled task webhook URL or secret | **Rotate** the task's URL, and set a new signing secret on the task and on the sender.                                                                                                                                                                                                                                                                           |
| Workflow hook path or secret         | Rename the hook in the workflow file. The new name gets a new path and secret; run `mn workflow hooks` and update the sender. The old path stops working.                                                                                                                                                                                                        |
| Guest link                           | **Stop sharing** on the thread.                                                                                                                                                                                                                                                                                                                                  |
| OpenConnect account                  | Remove the lost device's passkey in the account dialog and unlink environments you do not recognize. This does not sign the device out: its sign-in lasts up to 30 days after it was last used, and the approval setting in step 1 is what keeps it out of your environments. Deleting the account ends every sign-in at once and removes its environment links. |
| Relay signing key or Worker secret   | Replace it with `wrangler secret put` as in the [relay setup](../../infra/openconnect/README.md#60-second-self-host-setup-cloudflare-free-plan). Access tokens signed with the old key stop working.                                                                                                                                                             |
| Cloudflare API token                 | Revoke it in the Cloudflare dashboard, then create one with the same narrow scope.                                                                                                                                                                                                                                                                               |
| GitHub token or SSH key              | Revoke it in GitHub settings, then replace the repository secret that used it.                                                                                                                                                                                                                                                                                   |
| Apple Developer ID or notary key     | Revoke it in the Apple Developer account. Files signed before the revocation may stop opening, so publish a new release signed with the new certificate.                                                                                                                                                                                                         |

Deleting a leaked value from a commit does not take it back. Replace it.

## 4. Look at what was used

Do this after the revocations, so nothing new is added while you read.

- **Sessions.** `mn auth session list --json` shows each session's client, when it was issued and when it last connected. Look for ones you did not create.
- **Server trace.** `<home>/userdata/logs/server.trace.ndjson` records sign-ins and pairing under `EnvironmentAuth.*` spans. It rotates, so copy it first. See [Observability](./04_observability.md).
- **Webhook deliveries.** A task's **Deliveries** list shows each request it received and what happened to it.
- **Relay.** Workers logs in the Cloudflare dashboard are sampled, so a missing entry proves nothing. Cloudflare's account audit log covers deploys, secrets and tokens.
- **GitHub.** Check the account's security log, the repository's recent pushes, tags and releases, and Actions runs you did not start. Compare the published release checksums with your own copies.

If a published file or a release tag changed, mark that release as unsafe and publish a new version. Never reuse a version number.

## 5. Close it

Write down what was lost, when, what you revoked and what the logs showed, in a private [security advisory](https://github.com/mneves75/mncode/security/advisories). If other people were affected, publish the advisory once a fixed version is out.
