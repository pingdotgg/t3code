# Secrets

Keep credentials in 1Password instead of storing raw values in T3 Code, and let agents request one-off secrets in a private card instead of chat history.

> Note: **Settings → Secrets** is in preview and may not appear in every build. In-thread secret request cards from agents work everywhere.

## Connect 1Password

Install and sign in to the [1Password CLI](https://developer.1password.com/docs/cli/) (`op`) on the **T3 Code server machine**. On headless or remote servers, use a [1Password service account](./secrets-1password-service-account.md) or [1Password Connect](./secrets-1password-connect.md) so `op` doesn't wait for desktop approval.

1. Open **Settings → Secrets → Add provider** (configured per environment).
2. Enter a name and the 1Password account shorthand, sign-in address (without `https://`), or ID from `op account list`.

## Use secret references

Credential fields in Settings (provider env vars, source control tokens, usage keys, device host tokens) include a source picker: choose **Value** for a literal value or select your 1Password provider and paste a reference like `op://vault/item/field`.

- Click the check button to verify a reference immediately.
- T3 Code reads secrets on demand (e.g. when starting a provider). If 1Password is locked, unlock it on the server and click **Refresh** in **Settings → Providers**.
- Removing a secret provider clears fields referencing it in T3 Code without touching 1Password.

## When an agent asks for a secret

When an agent calls `request_secret`, T3 Code displays a private card in the thread (web, desktop, and mobile) instead of asking you to paste into chat.

- Enter a value (or pick a 1Password reference if configured and permitted) and click **Save securely**, or **Decline**.
- Values never appear in conversation history. For T3 tools, the secret is passed directly without exposing it to the agent; for shell commands, the card tells you that the value is written to a private temporary file readable by the agent's commands for ~24 hours.

### Answer a remote request from this device

This preview is limited to development builds on Mac and iPhone. It works on a new private, single-value request in the original thread over HTTPS or T3 Connect. File requests and requests with multiple fields use the existing form.

Check the host, environment ID and thread before sending. The host receives the password and may store it. “Send once” applies to this answer. For example, an MCP server can keep using the credential after it consumes the one-use reference. A link in the agent’s explanation doesn’t restrict where the password can be used.

- On a Mac with Touch ID, enable desktop app integration in 1Password. Choose “Link 1Password on this Mac” and enter a label and the account, vault and login item IDs. T3 keeps those identifiers in this Mac’s Keychain for the destination and project. Use “Change login” or “Forget” on a pending card to replace or remove the link. Choose “Send once with Touch ID” to confirm the linked login. T3 asks for Touch ID each time. 1Password may also ask for authorization, which can temporarily cover the whole account. T3 reads only the linked password field.
- On iPhone, tap “Open 1Password”, copy the password and switch back to T3. Tap Paste, check the destination and tap “Send once”. The password stays on the clipboard until overwritten or cleared. T3 never pastes automatically.
- To use the iOS password picker instead, enable [1Password AutoFill](https://support.1password.com/ios-autofill/). Tap “Use Password AutoFill” to focus the password field. Tap the key above the keyboard, choose 1Password and select the login. Use Face ID if prompted. Review the masked result and destination before tapping “Send once”. Cancel to return to manual entry. Leaving the thread or backgrounding T3 clears the selection.

AutoFill and the linked Mac login avoid the clipboard. Passwords with leading or trailing whitespace are unsupported. If you lose the connection, check the card’s recorded status before trying again. A saved answer confirms receipt only.

In the Mac development app, enable View > Check 1Password on Incoming Secret Requests on each participating Mac. While the same live request is open on both Macs, each can start its own CLI sign-in check. The check reads no vault item and never submits an answer. A warm session may skip Touch ID. When the host accepts a reply, including one from iPhone, the other cards close and T3 stops its pending checks. 1Password controls dismissal of its own windows. The setting resets on app restart.

For compatible remote tasks, ask the agent to use `request_secret`. Running `op` directly or choosing a server-side reference can still open a prompt on the host. A local answer cannot approve or dismiss that prompt.

## When you paste API keys

On web and desktop, paste one key per line, on its own or as `NAME=value`. Recognized keys appear as chips. Other lines stay in the draft, so check them before sending. Detection covers common key formats, including OpenRouter, Anthropic, OpenAI and GitHub. It can miss unfamiliar formats and keys embedded in prose. Public variables such as `VITE_*` are skipped. Older servers paste everything as text.

- Select a chip to check the value, rename it or remove it. If two keys have the same name, rename one or choose **Replace existing** on the duplicate.
- Choose **Secure key** or **Secure all** to save each key in a private file on the server. The agent can read the files for about 24 hours. Review your message before sending. It includes the names and file references. To switch machines, remove those references from the draft and secure the keys again on the new machine.
- **Paste as is** puts the full key in your draft after confirmation. **Ctrl+Shift+V** (**Cmd+Shift+V** on macOS) skips detection entirely.
- If the agent is asking for a secret, pasting a single key fills an empty hidden field on that request. You still choose whether to save it.
- If a question requires a minimum number of selections, pasted keys stay in your thread draft. Review them after you answer the question.
