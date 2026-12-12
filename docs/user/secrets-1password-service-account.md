# Read 1Password secrets without desktop approval

A service account lets the CodeShip server read a dedicated vault even when the
1Password desktop app is locked. Set it up on the **server** that runs the provider.
A phone or a browser connected to that server needs no token.

## Choose a vault

In 1Password, create a vault for the credentials this machine needs. Under
**Developer → Service Accounts**, grant a service account read access to that
vault only. Keep personal credentials outside it. Use a separate account per
machine so you can revoke one machine's access independently.

Use a trusted OS user. On macOS and Windows, assume agents and other programs
running as that user can read the stored token. Anyone allowed to manage providers on this
server can configure references to fields the service account can read.
Keep the token out of chat, environment variables, shell history and CodeShip
settings. A server-wide token can be inherited by agents and terminals.

On Linux, follow the [Linux service account instructions](./background-service.md#linux-service-account)
to authorize individual fields under a separate OS user. On macOS or Windows,
install the [1Password CLI](https://developer.1password.com/docs/cli/get-started/)
and save the token once as the user running CodeShip.

## macOS

Install the CLI at `/usr/local/bin/op` or `/opt/homebrew/bin/op`. In Terminal
using zsh, paste the whole block, then enter the token at the hidden prompt.
The built-in Keychain password prompt cuts long tokens off at 128 characters.
This block sends the token over standard input and checks every character
after saving it. To check the original length without displaying the token,
copy it on the Mac and run `/usr/bin/pbpaste | /usr/bin/wc -c`. Compare the
count with the length reported below. If the token is longer than 1,023
characters, Terminal can limit pasted lines. In that case, skip the block
and use Keychain Access to add a password to the login keychain. Set the
item name to `codeship-1password`, the account to `service-account` and the
password to the token. macOS may ask to let `/usr/bin/security` read this
item when you first check the reference.

```zsh
(
  set +x
  unset token
  read -rs 'token?1Password service account token: ' || exit 1
  echo
  if [[ ! $token =~ '^ops_[A-Za-z0-9_+/=.-]+$' || ${#token} -gt 4000 ]]; then
    echo 'Check the service account token.' >&2
    exit 1
  fi
  printf 'add-generic-password -s codeship-1password -a service-account -w %s\n' "$token" | /usr/bin/security -i || exit 1
  if [[ "$(/usr/bin/security find-generic-password -s codeship-1password -a service-account -w)" != "$token" ]]; then
    echo 'The saved token did not match.' >&2
    exit 1
  fi
  echo "Verified all ${#token} characters."
)
```

If this Keychain item already exists, check its vault access before replacing
it. Other automation may use the same item. Use Keychain Access to rotate it.
Keep the login keychain available while the server runs.

## Windows

Install the CLI at `%ProgramFiles%\1Password CLI\op.exe`. In PowerShell, store
the token with Windows Data Protection (DPAPI). Use the same Windows account
and computer that will read it. These commands prompt for the token and
refuse to overwrite an existing file.

```powershell
$folder = Join-Path $env:LOCALAPPDATA 'codeship-1password'
New-Item -ItemType Directory -Force -Path $folder | Out-Null
$file = Join-Path $folder 'service-account.dpapi'
if (Test-Path -LiteralPath $file) { throw 'Check the existing service account before replacing it.' }
Read-Host '1Password service account token' -AsSecureString | ConvertFrom-SecureString | Set-Content -LiteralPath $file
```

## Connect and verify

1. In **Settings → Secrets**, select the server, add a provider and choose
   **Service account**. Editing an existing provider changes how **all** of
   its references are read. Use a separate provider if some items still
   need desktop approval.
2. In **Settings → Providers & models**, choose the source for a field such
   as **API credits key**. Copy the field reference from the authorized vault.
   Moving or copying an item can change both the vault ID and the item ID.
   Match each key to its own account before changing a reference.
3. Use the check button beside the reference, then **Refresh**. A failed
   service-account read never opens the 1Password desktop app. Check the
   server's CLI location, OS credential, vault permissions and field reference.

CodeShip checks for changes hourly on eligible idle providers. Refresh after
rotating a credential to pick it up sooner. To switch back, edit the source,
select **Desktop integration**, and enter your 1Password account. To withdraw
access, revoke the service account in 1Password and restart the server to
clear cached values.
