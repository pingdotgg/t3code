# Secrets

## Connect 1Password

Install the [1Password CLI](https://developer.1password.com/docs/cli/) (`op`) on the host. Sign in there or configure headless access below. In **Settings → Secrets → Add provider** enter a name and account ID or sign-in address without `https://`. This preview setting may be unavailable in some builds.

Choose that provider in a credential field and enter `op://vault/item/field`. Use item IDs for titles with special characters. Click the check button to verify. If locked, unlock on the server and refresh the provider. Removing a provider clears references in T3 Code.

## Headless 1Password

**Agents can read vaults accessible to the server token.** Grant only necessary vaults. Choose one method in the server environment or a [`service.env`](./background-service.md#configure-the-service-environment) file protected with `chmod 600`.

- **Service account**. In 1Password → **Developer → Service Accounts** create a read-only account and save the one-time token as `OP_SERVICE_ACCOUNT_TOKEN`. Personal, Private and Employee vaults aren't available.
- **1Password Connect**. Deploy the API and sync containers. Set `OP_CONNECT_HOST` to the reachable HTTPS URL and `OP_CONNECT_TOKEN` to the scoped token. Leave `OP_SERVICE_ACCOUNT_TOKEN` unset. Test `curl -fsS "$OP_CONNECT_HOST/health"`.

Restart with `t3 service restart`. Add the provider as above using `my.1password.com` (ignored for token access). In a shell with the same variables, verify a real reference without printing it:

```sh
op read "op://Automation/provider-token/credential" >/dev/null && echo "Secret read"
```

## When an agent asks for a secret

Use the private request card and choose **Save securely** or **Decline**. With 1Password connected, pick it on the card and enter `op://vault/item/field` instead of each secret. T3 tools can use a value directly. For shell commands the agent can read the temporary file for about 24 hours.

## Pasting API keys

On web and desktop paste one key per line or `NAME=value`. Review every line before sending. Detection can miss keys and older servers paste plain text. `Cmd/Ctrl+Shift+V` bypasses detection.

Choose **Secure key** or **Secure all** to give the agent file references for about 24 hours. Secure them again when switching machines. **Paste as is** puts the key in your message.
