# Device approval

When an agent that T3 started runs `sudo`, a phone approves that command with
a hardware-backed key, and the approval can cover the other sudos written in
the same agent command (see [Session grants](#session-grants)). Four components share the formats below: the root-owned
PAM module and `t3-elevation` helper (Rust), the T3 server (TypeScript), the
Android signer (Kotlin), and the clients. The same keys also approve latch
capability leases ([Capability approvals](#capability-approvals)). Every format
here is versioned; a change that an older peer would misread needs a new
version number.

## Trust model

- The PAM module runs as root inside `sudo`. It builds the payload, keeps the
  nonce in its own memory, and verifies the signature itself.
- The T3 server runs as the user, the same uid as every agent. It is an
  untrusted relay: it can delay, drop, or deny, but it cannot approve.
- The phone holds the private key and signs exactly the payload bytes it
  rendered. No component re-serializes the payload, so there is no
  canonicalization.
- Thread attribution, the explanation, and every display field outside the
  payload are UX only. Clients show the signed `session.command` (or the
  signed argv), never the server's `agentCommand`, as the command line.
- A grant is root-owned module state. The server never sees the sudos it
  approves.

## Encodings

- Binary values are base64url without padding (RFC 4648 §5). Decoders reject
  padding and characters outside `A-Z a-z 0-9 - _`.
- Times in the payload and socket messages are integer Unix seconds. Times in
  files are RFC 3339 UTC with a `Z` suffix.
- **keyId** = base64url of the first 16 bytes of `SHA-256(SPKI DER)`, 22
  characters. A keyId that does not match `^[A-Za-z0-9_-]{22}$` is rejected
  before it is used in a path.

## Signed payload (v1)

The module emits one compact JSON object, UTF-8, no BOM, no trailing newline,
at most **16384 bytes**. Keys appear in this order, with no others (`session`
only when present):

| Field                   | Type                                     | Meaning                                                                                                                                                                 |
| ----------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v`                     | `1`                                      | Payload version.                                                                                                                                                        |
| `kind`                  | `"sudo"`                                 | Closed enum. Clients refuse kinds they don't know.                                                                                                                      |
| `nonce`                 | base64url, 32 bytes                      | Fresh per request.                                                                                                                                                      |
| `issuedAt`, `expiresAt` | int                                      | Module clock. `0 < expiresAt − issuedAt ≤ 300`.                                                                                                                         |
| `host`                  | `{ name, machineId }`                    | `name` is `gethostname()`. `machineId` is base64url `SHA-256` of `/etc/machine-id` without its trailing newline (Linux) or of the `IOPlatformUUID` string (macOS).      |
| `user`, `uid`           | string, int ≥ 0                          | The requesting user (real uid).                                                                                                                                         |
| `runAs`                 | string                                   | Target user (`-u`, default `root`). An id names its user: `#0 (root)`.                                                                                                  |
| `runAsGroup`            | string \| null                           | Target group from `-g`, else `null`. An id names its group: `#0 (wheel)`.                                                                                               |
| `argv`                  | string[]                                 | sudo's own argv, unchanged.                                                                                                                                             |
| `command`               | `{ argv, resolvedPath, warnings }`       | What sudo will run, from the module's parse of sudo's options.                                                                                                          |
| `cwd`                   | string                                   | The caller's working directory.                                                                                                                                         |
| `service`               | string                                   | `PAM_SERVICE` (`sudo`, `sudo-i`).                                                                                                                                       |
| `keyIds`                | string[]                                 | keyIds enrolled for `user`, sorted.                                                                                                                                     |
| `session`               | `{ id, leaderStart, maxUses, command? }` | Optional. Present when approving also covers up to `maxUses` other sudos written in `command`, the session leader's `-c` string. See [Session grants](#session-grants). |

`command`:

- `argv`: the program and its arguments. `-s` and `-i` resolve to the shell
  (`$SHELL`, or the target user's login shell). `-e` gives
  `["sudoedit", ...files]`. If sudo's argv has any option the module does not
  fully understand, `argv` is sudo's argv without `argv[0]`, unparsed.
- `resolvedPath`: absolute path of the program sudo will execute, resolved with
  sudo's own PATH and `secure_path` rules, or `null` (unparsed, `-e`, not found,
  or not certain). sudo.ws searches relative PATH entries against the cwd and
  reads the last `PATH=` in its environment; sudo-rs skips relative entries and
  reads the first. On Linux either may be installed, so the module resolves
  with both and shows a path only when they agree.
- `warnings`: objects `{ "code": string, "arg"?: int }`. `arg` indexes
  `command.argv`. Codes in v1:

  | Code                     | When                                                                                                    |
  | ------------------------ | ------------------------------------------------------------------------------------------------------- |
  | `user_writable_program`  | `resolvedPath` is writable by the requesting user.                                                      |
  | `user_writable_argument` | `command.argv[arg]` is a path the user can change before it is used: one entry per argument. See below. |
  | `shell`                  | The program is a shell running a script file rather than a `-c` string.                                 |
  | `unparsed_options`       | sudo's options were not understood; `command.argv` is raw.                                              |
  | `edit`                   | `-e` / sudoedit.                                                                                        |
  | `unresolved_program`     | The module can't tell which file sudo will run; `resolvedPath` is `null`.                               |
  | `user_environment`       | sudoers may pass the command a variable from sudo's environment outside a harmless set. See below.      |
  | `user_writable_cwd`      | The command reads its cwd and the user can replace `cwd` or an entry in it (not with `-i`, `-e`).       |
  | `dev_attestation`        | `command.argv[arg]` is `--allow-dev-attestation`: a debug build of the app may enroll.                  |
  | `test_attestation`       | `command.argv[arg]` is `--allow-test-attestation`: an emulator or unverified device may enroll.         |

  A `-c` string is shown verbatim as `command.argv`, so `sudo sh -c "…"` gets
  no `shell` warning; a shell that would read its code from stdin is declined
  instead (see [Declines](#declines)).

  An argument gets `user_writable_argument` when it exists and the user can
  write it, replace it (a writable directory on the way), or change what it
  points to (a symlink whose target is replaceable), or when it doesn't exist
  and the user can create it (its nearest existing ancestor is replaceable).
  A missing argument counts only when it is absolute or starts with `./` or
  `../`, or contains `/` or `.` for a program that reads files by name from
  the cwd (an interpreter's script, a cwd reader below). Other missing words
  are names, so `systemctl restart nginx.service` or `brew install
  mongodb/brew/x` from a project directory stays clean. Option values
  are checked the same way: after the first `=` of `--name=value` and
  `name=value`, and from the first `/` of a short-option cluster (`-tf/x`,
  `-I./include`). Character devices such as `/dev/null` don't count as
  writable.

  `user_writable_cwd` only applies to commands that read the cwd: build tools
  and other programs that load config or code from it (`CWD_READERS` in
  `native/t3-elevation/src/sudo_argv.rs`), `python` and `node` unless given a
  script path, `nix` with a relative or implicit flake, `docker compose` and
  `build`, and shell strings that run one of these or a relative path. A
  writable cwd under `sudo systemctl …` changes nothing, so it isn't flagged.

  For `user_environment` the module evaluates `env_reset`, `env_keep` and
  `env_check` for the user, target and resolved program, starting from the
  compiled-in lists that sudo.ws and sudo-rs share. The harmless set is
  locale, terminal, display and agent-socket variables
  (`HARMLESS_ENV` in `native/t3-elevation/src/sudoers.rs`). A binding it can't evaluate
  (an alias, a glob) may add variables but never removes them.

  Clients render an unknown code as a generic red warning showing the code. A
  warning only adds caution, so this is safe without a version bump.

Decoding (clients, `decodeElevationPayload` in contracts) checks, in order, and
returns the first failure: `too_large` (over 16384 bytes), `invalid_json`
(invalid UTF-8, BOM, not a single JSON object), `unsupported_version`
(`v` ≠ 1), `unknown_kind` (neither `sudo` nor `capability`), then `invalid`
(missing or extra keys, keys out of the order above, wrong types, bad lengths,
the time rule). Clients that sign must decode the bytes they sign, render only
from the result, and sign under the context of its `kind`.

Argv or cwd bytes that are not valid UTF-8 can't be shown faithfully, so the
module fails the stack with `invalid_encoding` instead of building a payload.

### Signature

- Context: the 16 ASCII bytes `t3-elevation-v1` followed by one `0x00`
  (`kind: "capability"` uses its own, see
  [Capability approvals](#capability-approvals)).
- Signed message: `context || payload`.
- Response object, identical on the RPC and on the socket:
  `{ keyId, alg, signature, webauthn? }`.
  - `es256-der`: ECDSA P-256 with SHA-256 over the message; `signature` is the
    DER `SEQUENCE { r, s }`. Android `SHA256withECDSA` produces this directly.
    High-S signatures are accepted; signatures are never used as identifiers.
  - `webauthn-es256`: a browser passkey's assertion. The challenge is
    base64url(`SHA-256(context || payload)`), `webauthn` carries
    `authenticatorData` and `clientDataJSON` (base64url), and `signature` is the
    DER signature over `authenticatorData || SHA-256(clientDataJSON)`. The module
    checks, in order: `type` is `webauthn.get`; the challenge; `origin` equals the
    key's origin exactly; `crossOrigin` is absent or false; the rpIdHash; UP, then
    UV, set; BE clear unless the user's config sets `allow_synced_passkeys`, since
    a backup-eligible passkey can sync to devices nobody enrolled; the signature.
    BE is read from each assertion, not from the key file, so turning the setting
    off stops a synced key at once. `signCount` is ignored: device-bound platform passkeys
    report 0. `webauthnVerify` in the test vectors names the failing step.
  - A key signs only in its own format: an `es256` key never in an assertion, and a
    passkey's key only inside an assertion from its site.

The module verifies in this order and stops at the first failure:
`unsupported_alg` → `unknown_key` (keyId not enrolled) → `expired` (module clock
`now ≥ expiresAt`) → `bad_signature` (anything else, including non-DER input).
The server runs the same signature check before forwarding an approval, so a
bad answer from one client doesn't consume the request.

### Display escaping

Every string from the payload is shown through `escapeElevationDisplayText`. It maps each
code point and leaves everything else unchanged:

- `\` → `\\`; LF → `\n`; CR → `\r`; TAB → `\t`;
- every other code point in general category Cc, Cf, Cs, Zl, Zp, or Zs except
  U+0020, every `Default_Ignorable_Code_Point`, and U+2800 (braille blank) →
  `\u{HEX}`, uppercase hex without leading zeros (`\u{1B}`, `\u{202E}`).

That covers ANSI escapes, bidi controls, zero-width characters, line separators,
look-alike spaces, and blank letters such as U+3164 that make an argument look
empty or two arguments look the same. Clients show the whole argv, one element per entry, and
never truncate it silently.

## Enrollment and the comparison code

**Comparison code**: take the first 50 bits of `SHA-256(SPKI DER)`, most
significant bit first, as ten 5-bit groups; map each through Crockford base32
(`0123456789ABCDEFGHJKMNPQRSTVWXYZ`); format as `XXXXX-XXXXX`.

**Enroll argv.** The helper accepts exactly this grammar, and clients show
"Add device" with the comparison code exactly when `command.argv` matches it,
`resolvedPath` is the installed helper `/usr/local/lib/t3-elevation/t3-elevation`,
and there is no `user_writable_program` warning (`parseElevationEnrollCommand`).
A helper its owner can replace after approval could enroll any key, so it shows
as a plain command:

```
<path>/t3-elevation enroll --user <user> --label <label> --public-key <b64url SPKI>
                           ( --challenge <b64url>
                             [--allow-dev-attestation | --allow-test-attestation]
                           | --unattested [--rp-id <rpId> --origin <origin>] )
```

Each value is its own argv element; options may come in any order, each at
most once, and nothing else is allowed. The basename of `argv[0]` is
`t3-elevation`. Clients still show the full argv and warnings, and flag
either attestation option.

**Unattested keys.** A Mac's Secure Enclave key and a browser's passkey carry no
attestation the helper can check, so `--unattested` says so in the argv the
approver sees. Nothing but that approval admits them: an enrolled device
approving the "Add device" code, or the sudo password, which also lets the first
one in through `install --unattested`. Without the option the helper requires a
verified attestation chain, so an unattested key never takes the phone's path.
`--rp-id` and `--origin` make the key a passkey bound to that site. The origin
must be exactly what a browser writes into clientDataJSON: `https://host[:port]`
or `http://localhost[:port]`, with no default port, and the rpId must be the host
or a parent of it (`elevationWebauthnSite`, mirrored by `webauthn_site` in the
helper).

**Attestation trust.** Release builds of the helper pin the Google attestation
roots, the app package, and the app's signing digests
(`T3_ELEVATION_ANDROID_SIGNING_DIGESTS` at build time). `--allow-dev-attestation`
is for debug builds of the app on real phones: it keeps the root, hardware and
verified-boot checks and only widens the app pins to the dev packages and the
digests in `T3_ELEVATION_ANDROID_DEV_SIGNING_DIGESTS`.
`--allow-test-attestation` drops the device checks for emulators and the VM
fixture chains, so a key enrolled with it proves nothing about the device. The
module warns on both in the approval itself. The server passes the dev option
for `T3_ELEVATION_ALLOW_DEV_ATTESTATION=1` and the test option for
`T3_ELEVATION_ALLOW_TEST_ATTESTATION=1`, which only a server running from
source honors (`elevationAttestation` in `ElevationService.ts`).

**Attestation challenge.** The phone draws 32 random bytes, uses them as the
key's attestation challenge, and they travel in the enrollment object and the
enroll argv. The helper requires the attested challenge to equal them and the
attested key creation time to be within 10 minutes of its clock. Freshness
comes from the device's attestation, so no root state is needed between
requesting a challenge and enrolling.

**Enrollment object** (helper stdin with `--key -`, or a file path):

```json
{
  "label": "Pixel 9 Pro Fold",
  "publicKey": "<b64url SPKI DER>",
  "challenge": "<b64url 32 bytes>",
  "attestationChain": ["<b64url DER, leaf first>", "..."]
}
```

An unattested key's object is `{ label, publicKey, webauthn? }`, where a passkey's
`webauthn` is `{ rpId, origin, credentialId, authenticatorData }`; the credential
ID and the registration's authenticator data ride only here, not in the argv.
Unless the user's config sets `allow_synced_passkeys`, a registration with BE
set is refused before it is enrolled (`synced_passkey`), first by the browser and
server and again by the helper, as is one whose rpIdHash or credential ID doesn't
match (`invalid_passkey`). With `attestation: "none"` nothing signs that data, so
this only stops an honest mistake early; the BE check in every assertion is the
guarantee. The key file keeps the site, whether BE was set (`synced`), and the
AAGUID, which clients map to a password manager's name. For
`enroll`, `label`, `publicKey`, `challenge`, and a passkey's `rpId` and `origin`
must equal the argv values.

**Which key is this client's.** Status lists every key on a machine but not
which client holds it, so a browser keeps its own map from environment to
`{ keyId, credentialId, rpId }` in localStorage, the same profile and origin
its passkey belongs to (`browserElevationApprover.ts`). It is written when the
passkey is made, before the machine accepts it, so the card and Settings treat
the browser as an approver only while the machine's keys include that keyId.

**Enroll stdin.** `enroll` reads the line `t3-elevation-input-v1`, then the
enrollment object. With a password, the server puts the password line first for
`sudo -S`, but sudo reads it only when PAM asks; Touch ID or an enrolled phone
can approve without it. The helper skips at most one line before the marker,
zeroes it, and rejects input without the marker (`helperInput` in the test
vectors). `install --key -` reads the object without the marker.

## Socket protocol

- Unix stream socket at `<T3 stateDir>/elevation.sock`, mode 0600 (0660 when
  latchd runs under another uid, see [Capability approvals](#capability-approvals)),
  path at most 100 bytes. One connection per sudo invocation.
- NDJSON: one UTF-8 JSON object per `\n`-terminated line, at most 262144 bytes
  per line. Every message has a `type`. Unknown fields are ignored. An unknown
  `type`, an over-long line, or invalid JSON ends the connection.
- There are no error messages. Either side closes; the module treats any close
  or protocol violation as `expired` (fail closed).

Before connecting, the module `lstat`s the path: it must be a socket, not a
symlink, owned by the requesting uid, in a directory owned by that uid or root
and not group- or world-writable. After connecting, the peer uid
(`SO_PEERCRED` / `getpeereid`) must equal the requesting uid. Any failure is
handled like "T3 down".

| Direction   | Message                                                                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------------------------------- |
| module → T3 | `{"type":"hello","v":1,"user","uid","service","host":{"name","machineId"},"argv":[...],"cwd","chain":[...]}`                |
| T3 → module | `{"type":"hello_reply","v":1,"decision":"mine"\|"not_mine","ownSudo"?:true}`                                                |
| module → T3 | `{"type":"request","payload":"<b64url payload bytes>"}`                                                                     |
| T3 → module | `{"type":"response","decision":"approve","keyId","alg","signature","webauthn"?}` or `{"type":"response","decision":"deny"}` |
| T3 → module | `{"type":"cancel","reason":"shutdown"\|"interrupted"}`                                                                      |
| module → T3 | `{"type":"result","outcome":"approved"\|"denied"\|"expired"\|"bad_signature"\|"too_large"\|"invalid_encoding"}`             |

- `chain[0]` is sudo's parent, then each ancestor up to 32 entries or pid 1:
  `{ "pid", "ppid", "startTime", "exe": string|null, "argv": string[]|null, "argvTruncated": bool }`.
  `startTime` is field 22 of `/proc/<pid>/stat` (clock ticks since boot) on
  Linux and `p_starttime.tv_sec` (Unix seconds) on macOS; the server records
  the same value for processes it spawns. `argv` holds at most 16 KiB per
  entry, invalid UTF-8 replaced with U+FFFD. Hello strings are for
  attribution only.
- `hello_reply` carries no thread or explanation; attribution stays inside the
  server. A server that doesn't speak the hello's `v` answers `not_mine`.
- `ownSudo: true` marks a sudo the server runs itself (its live test, helper
  operations). The module never adds `session` to it, and skips declines only
  for probes and the helper, so a lying server can only send a probe to the
  phone.
- After `mine`, the module either sends `request`; sends `result` with
  `too_large` / `invalid_encoding` and closes; or declines by closing without a
  request (the server records nothing).
- The module sends one `result` after the single `response` it accepts, then
  closes. On `cancel` it closes without a result.

Timeouts:

- Module: connect plus `hello_reply` within 3 s, otherwise "T3 down". A
  `response` until `expiresAt` on its own clock.
- Server: `hello` within 3 s of connecting. A sudo under a provider process
  gets its reply from the chain alone, before any store read, since a busy
  database can outlast the module's 3 s; its thread is picked after the reply.
- Server: `request` within 5 s of `mine`, otherwise close. With no `result` by
  `expiresAt + 5 s` on its clock, mark the request `expired` and close.

Outcomes map to PAM results as in the spec: approve, or a
[session grant](#session-grants) → `PAM_SUCCESS`; every failure after `mine`
→ `PAM_CRED_INSUFFICIENT`; `not_mine`, "T3 down", and
unsafe config → `PAM_IGNORE`, or `PAM_CRED_INSUFFICIENT` when sudo's argv has
`-n`. The module can't ask sudo how it parsed its argv, so it scans it with the
option table, arity and long-option prefix rules of each sudo that may be
running (sudo.ws, and sudo-rs on Linux). A sudo that would reject the argv
can't be the caller; `-n` counts only when every other one sees it. Anything
less certain stays `PAM_IGNORE`, so an interactive sudo never fails early.

### Messages to the agent

The module writes one line to fd 2 after a deny (`t3: the user denied this
sudo…`), an expiry or a timeout (`t3: the user didn't approve in time…`), a
cancel or a server that goes away mid-request (`t3: T3 withdrew this
request…`), and for each decline (all in
`native/t3-elevation/src/decline.rs`). Lines start with `t3: `. sudo-rs drops
PAM conversation messages without a terminal, and agents run sudo without one,
so the module writes to the inherited stderr rather than through PAM. "T3
down", `not_mine` and unsafe config print nothing.

sudo prints its own lines after every failure, and no PAM code silences them:
sudo.ws (macOS and Linux) prints `PAM authentication error: …` and `a password
is required`, sudo-rs `PAM error: …`. The codes that would change the text
(`PAM_AUTH_ERR`, `PAM_MAXTRIES` and the like) make both retry and report
incorrect password attempts instead, so failures stay `PAM_CRED_INSUFFICIENT`
and each line ends by telling the agent sudo's lines are expected.

### Declines

After `mine`, and before any grant is used, the module turns some requests
back with a hint instead of asking the phone: `-S` (a piped password would
reach the command), targeting the caller's own user, probes that run nothing
(`-v`, `-l`, `sudo true`), options it can't show (`unparsed_options`), bare
`-s` / `-i`, an interpreter or shell reading its code from stdin, and a
user-writable program when a system copy of the same name exists. The hints
name the fix (`sudo env NAME=value`, `-c`, the system path). Declines apply
only to sudo T3 claimed, so a person's own sudo behaves as before.

## Capability approvals

latchd, the user's credential broker, asks before it lends an agent a
credential: a capability lease that allows `capability.verb` on
`capability.target` for at most `leaseTtlSecs` seconds and `maxUses` uses.
latchd builds the payload, keeps the nonce, verifies the signature and mints
the lease. T3 relays the request exactly as it relays a sudo, and can neither
approve nor mint.

The payload follows the rules of [Signed payload (v1)](#signed-payload-v1)
(16384 bytes, compact UTF-8, exact key order, no other keys, the same time
rule) with these keys:

| Field                   | Type                                                   | Meaning                                                                                    |
| ----------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `v`, `kind`             | `1`, `"capability"`                                    |                                                                                            |
| `nonce`                 | base64url, 32 bytes                                    | Fresh per request.                                                                         |
| `issuedAt`, `expiresAt` | int                                                    | latchd's clock. `0 < expiresAt − issuedAt ≤ 300`.                                          |
| `host`                  | `{ name, machineId }`                                  | As for sudo.                                                                               |
| `brokerKeyId`           | base64url, 16 bytes                                    | latchd's own key.                                                                          |
| `user`, `callerUid`     | string, int ≥ 0                                        | The user whose keys approve, and the uid of the process that asked latchd.                 |
| `sessionId`             | string                                                 | The asking agent's `T3CODE_THREAD_ID`, unverified. May be empty.                           |
| `capability`            | `{ id, verb, target, methods, leaseTtlSecs, maxUses }` | Non-empty strings, `methods` a list of non-empty strings (may be empty), the two ints ≥ 1. |
| `keyIds`                | string[]                                               | keyIds enrolled for `user`, sorted.                                                        |

- Context: the 20 ASCII bytes `latch-capability-v1` followed by one `0x00`;
  the signed message is `context || payload`. The response object, algorithms
  and WebAuthn checks are those of [Signature](#signature), so a signature over
  a sudo can't approve a lease or the other way round.
- Socket: latchd connects to `elevation.sock` and sends `request` first, with
  no `hello`. The rest is the sudo exchange: `response` or `cancel` from T3,
  then one `result` from latchd. The server closes without answering when the
  payload doesn't decode, isn't a capability, or names another `user`, and it
  ignores a `hello` from any peer but root, so only the PAM module speaks for a
  sudo.
- Peers: besides root, the server accepts only latchd's uid. By default that is
  the server's own uid and the socket stays 0600. When latchd runs as another
  account, `T3_ELEVATION_CAPABILITY_PEER_UIDS` lists its uids (comma-separated);
  the socket becomes 0660, and the server's own uid is then refused, so agents
  that share it can't raise prompts. A set value with no valid uid admits only
  root. The deployment gives the socket a group latchd belongs to and lets
  that group search the state directory.
- Key owner: `user` above, the `/etc/t3-elevation/users/<user>.toml` config and
  the keys under `/etc/t3-elevation/keys/<user>/` belong to
  `T3_ELEVATION_KEY_USER`, else the server's own user. Set it when the server
  runs under a service account (`User=agent`) for a person's keys.
- A request whose `sessionId` names a thread with a live run is recorded on
  that run as an `elevation_request` item with `kind: "capability"`, mirroring
  `capability` and `host.name` beside the signed `payload`. Like a sudo item it
  becomes the thread's pending request, so the relay pushes it to the phone
  (`pendingRequestKind: "sudo"`, which marks any device approval) and the card
  shows in the thread. A request no live run matches, such as one from a
  terminal, has no turn item and is listed apart. Clients older than this read
  `kind` as `"sudo"` only, so a thread holding a capability item fails to
  decode there until they update.
- Clients sign only from the decoded payload, refused unless it decodes as the
  item's `kind`, and render the card from it: `capability.id` and `verb`,
  `methods` and `target`, the lease (`leaseTtlSecs`, `maxUses`), `callerUid`
  and `host.name`, all through [display escaping](#display-escaping). History
  falls back to the mirrored `capability` only if the payload no longer
  decodes. The explanation is ignored.
- Signers choose the context from the decoded `kind`: the browser approver and
  desktop main decode before they sign, `t3-se-sign sign --context
  sudo|capability` (default `sudo`), and the Android module's `sign` takes an
  optional trailing `"capability"`. An older native signer rejects the extra
  argument, so it fails closed instead of signing a lease as a sudo.
- When a thread settles, is archived or is deleted, the server asks latchd to
  revoke its leases with one unsigned line,
  `{"v":1,"id","op":"session_revoke","session_id"}`, and reads one reply of at
  most 65536 bytes with the same `id` and `code: "ok"` on success:
  `{"v":1,"id","code":"ok","payload":{"kind":"session_revoked","revoked":<n>}}`
  on `agent.sock`, or `{"v":1,"id","ok":true,"code":"ok",...}` on `admin.sock`
  (`LatchRevocation.ts`). latchd takes it on `agent.sock`, which agents and a
  server running as `User=agent` may reach, and on `admin.sock`. Only a
  signature can widen a lease and anyone may narrow one, so this is best
  effort: it never holds the thread up, and a missing latchd or a refusal only
  logs.
- The revocation socket is the first set of `LATCH_REVOKE_SOCKET`,
  `LATCH_AGENT_SOCKET` and `LATCH_ADMIN_SOCKET`. Without one, the server tries
  `~/Library/Caches/latch/agent.sock` on macOS, and on Linux
  `/run/latch/agent.sock`, then `$XDG_RUNTIME_DIR/latch/agent.sock`. It uses
  the first path that is a socket itself, not a symlink, and not
  world-writable. A per-user default, which another user could bind first,
  must also be owned by the server's uid; a configured path or the shared
  `/run/latch/agent.sock` may belong to latchd's own account.

Vectors:
[`packages/contracts/test-vectors/capability-approval.json`](../../packages/contracts/test-vectors/capability-approval.json),
signed with the test keys of `device-approval.json`.

## Session grants

An agent command such as `sudo apt update && sudo apt install x` would
otherwise ask once per sudo. The module reads the session leader's `-c` string
from the kernel, finds the sudos written at command positions in it
(`native/t3-elevation/src/shell_words.rs`, ported to
`packages/client-runtime/src/elevationCommand.ts` and pinned by
`packages/contracts/test-vectors/elevation-commands.json`), and signs that
string as `session.command`. On approval it records each other written sudo
with literal arguments, resolved and checked as if it were the request, and a
later sudo passes without the phone only when:

- it is one of those calls, used once: the same argv, resolved program, `-u`
  and `-g`, and cwd;
- the session (`getsid`) is the same, and its leader is alive with the same
  start time and argv (Linux: `/proc`; macOS: `KERN_PROCARGS2`);
- it is the command's last call when it leads the session itself (zsh and bash
  exec a `-c` string's last command);
- it is within the approval window, counted from the request, and the
  approving key is still enrolled.

The module adds `session` only when the session can't carry other commands,
judged from root-readable kernel facts: the leader and every process between it
and sudo are shells listed in `/etc/shells` whose path is root-owned and not
writable by the user, the leader has a `-c` string and no controlling
terminal. Anything the tokenizer can't read statically means no grant:
command substitution, `$'…'`, process substitution, `case`, `[[`, functions,
or an operand that expands. Claude Code's wrapper (`… && eval '<cmd>' <
/dev/null && pwd -P >| /tmp/claude-…-cwd`) is unwrapped and the inner command
read the same way. Sudos with their own warnings, declines, and the helper
(`t3-elevation`) are not covered and ask the phone.

A sudo that a live grant doesn't cover logs one `LOG_AUTHPRIV` line,
`t3-elevation: grant miss: <category> uid=<uid> session=<sid>` (categories:
`Miss` in `grant.rs`), never argv or paths. It exists to measure whether
reading expansions the approved text shows (`f=/x; sudo cp "$f" /etc`) is
worth building. Count them on macOS with `log show --last 7d --predicate
'process == "sudo" AND eventMessage BEGINSWITH "t3-elevation: grant miss:"' |
grep -o 'miss: [a-z-]*' | sort | uniq -c`, and on Linux with `journalctl
--facility=authpriv -o cat | grep -o 'grant miss: [a-z-]*' | sort | uniq -c`.

Residual risks: a same-uid process can run a covered call itself, once, inside
the window, the session and the same cwd; relative arguments resolve against
that cwd. A process that can ptrace or preload into the leader before the first
sudo changes the string the phone shows rather than what it covers. zsh-only
syntax is read with POSIX rules, which can only drop calls. On macOS with Nix,
`/etc/shells` must list the store shell an agent runs for its sessions to
qualify, and must be a root-owned file: nix-darwin's `environment.shells` links
it into the group-writable store, which fails the root-safe check and empties
the list, so install a copy at activation instead.

Grants live in `/run/t3-elevation` (Linux tmpfs) or `/var/db/t3-elevation`
(macOS, where `/var/run` isn't root-only), one `<uid>-<sid>.json` per session.
The directory is created 0700 and checked like the rest of the root-owned
state; files are 0600, read without following symlinks, at most 128 KiB,
written to a temporary file and renamed under an exclusive lock on the
directory. An unreadable, unsafe or malformed grant is no grant, and expired,
spent or orphaned grants are removed on the next approval.

## Root-owned state

All directories are root-owned 0755 and files root-owned 0644. The module
returns `PAM_IGNORE` (or `PAM_CRED_INSUFFICIENT` with `-n`) if any component of
a path it reads is not root-owned or is group- or world-writable.

`/etc/t3-elevation/users/<user>.toml`. Without it, the module returns
`PAM_IGNORE` before any IPC.

```toml
version = 1
enabled = true
socket = "/Users/kgriset/.t3/userdata/elevation.sock"
approval_window_seconds = 100 # optional; default 100, clamped to 10..300
session_max_uses = 16 # optional; default 16, clamped to 0..64; 0 asks for every sudo
allow_synced_passkeys = false # optional; default false
```

Unknown keys are ignored; `version` other than 1 or `enabled = false` means
`PAM_IGNORE`. `allow_synced_passkeys` lets passkeys a password manager syncs
enroll and approve: anyone with that account could approve. Only the helper's
`policy` command changes it, and only in a config `installed-by-t3.json` records;
a config written by Nix or by hand is changed there. While it is off, the module
leaves keys whose file says `synced` out of `keyIds`, so no client offers them;
the BE check still refuses a synced assertion from any other key.

`/etc/t3-elevation/keys/<user>/<keyId>.json`:

```json
{ "version": 1, "keyId": "<22 chars>", "alg": "es256", "publicKey": "<b64url SPKI DER>",
  "label": "Pixel 9 Pro Fold", "securityLevel": "strongbox" | "tee" | "software",
  "enrolledAt": "2026-10-30T12:00:00Z",
  "attestationSummary": { "packageName": "...", "signingCertDigest": "<b64url SHA-256>", "devAttestation": false, "testAttestation": false } }

{ "version": 1, "keyId": "...", "alg": "es256", "publicKey": "...", "label": "MacBook Pro",
  "securityLevel": "secure_enclave", "enrolledAt": "..." }

{ "version": 1, "keyId": "...", "alg": "webauthn-es256", "publicKey": "...", "label": "Chrome on Mac",
  "securityLevel": "webauthn", "enrolledAt": "...",
  "webauthn": { "rpId": "app.t3.codes", "origin": "https://app.t3.codes", "credentialId": "<b64url>" },
  "synced": true, "aaguid": "d548826e-79b4-db40-a3d8-11116f7e8349" }
```

`synced` (absent means false) and `aaguid` (absent when the browser zeroed it)
appear only on passkeys; older modules and servers ignore them.

The module ignores a key file whose name, `keyId`, and derived keyId disagree,
and a `webauthn-es256` file without a valid site or with an `attestationSummary`.
The version stays 1: older modules skip both new shapes (no `attestationSummary`,
or an unknown `alg`), and older servers skip them for their `securityLevel`.
`devAttestation` is set by either option and `testAttestation` only by
`--allow-test-attestation`; `software` only appears with the latter. Last-used times are
the server's own state, never written here.

`/etc/t3-elevation/installed-by-t3.json`, read and written only by the helper:

```json
{
  "version": 1,
  "installedAt": "...",
  "helperVersion": "0.1.0",
  "changes": [
    {
      "path": "/etc/pam.d/sudo",
      "action": "modified",
      "backup": "/etc/t3-elevation/backup/etc/pam.d/sudo",
      "sha256Before": "<hex>",
      "sha256After": "<hex>"
    },
    { "path": "/etc/sudoers.d/t3-elevation", "action": "created", "sha256After": "<hex>" },
    { "path": "/etc/t3-elevation/keys/kgriset", "action": "created_dir" }
  ]
}
```

Backups keep mode and owner. Uninstall walks `changes` in reverse and touches a
path only if its current hash still equals `sha256After`.

## Installed state (§7.1 of the design)

Any tool may produce this state; T3 verifies it whoever installed it.

- **PAM.** Linux-PAM: the first `auth` line of `/etc/pam.d/sudo`, and of
  `/etc/pam.d/sudo-i` when it exists and doesn't include `sudo`, is
  `auth [success=done ignore=ignore default=die] <abs path>/pam_t3_elevation.so`.
  macOS: `/etc/pam.d/sudo_local` begins with
  `auth sufficient <abs path>/pam_t3_elevation.so` then
  `auth requisite <abs path>/pam_t3_elevation.so mode=gate`. Any path works,
  including a Nix store path.
- **Protocol marker.** The module binary contains the bytes
  `\0t3-elevation-module protocol=1\0`. Verification reads the file and parses
  the decimal after `protocol=`; it never loads the library.
- **sudoers** (any file under `/etc/sudoers.d`, validated with `visudo -cf`):
  `Defaults:<user> noninteractive_auth`, `Defaults:<user> !requiretty`,
  `Defaults:<user> timestamp_timeout=0`, `Defaults:<user> always_set_home`,
  `Defaults:<user> !env_editor`, and
  `Defaults:<user> env_keep -= "HOME EDITOR VISUAL SUDO_EDITOR PATH KDEDIR QTDIR"`.
  The payload can't show the environment, so an approved command must not
  inherit variables that point root's code at the user's files: macOS keeps
  HOME, the editors and PATH (it has no `secure_path`), Fedora keeps KDEDIR and
  QTDIR. `!env_editor` also covers command-specific keeps such as Arch's
  `Defaults!/usr/bin/visudo env_keep += "SUDO_EDITOR EDITOR VISUAL"`, which
  sudo applies after user Defaults.
- **Config** `users/<user>.toml` pointing at the owning server's socket.
- **Keys dir** `keys/<user>/` exists, root-owned. External tools create it but
  never manage its contents; the helper writes keys.

Static checks cover the PAM line, the marker, the config, and the keys dir. The
rest is proven only by a sudo approved on a device. Clients don't offer a test
`sudo -n true` (a fingerprint that approves nothing teaches users to approve
blind), so the first agent sudo is the proof; the service's `test` remains for
tooling. Only root can read
sudoers, so the module checks the six lines itself on every request (any binding
order or file, as long as each appears as `Defaults:<user>` or a global
`Defaults`); without one of them it returns `PAM_IGNORE`, and the live test
fails.

## Helper CLI

Every subcommand prints one JSON object on stdout and exits 0 on success:
`{ "ok": true, ... }`, or `{ "ok": false, "error": { "code": string, "message": string } }`
with a non-zero exit. `status` runs unprivileged; the rest need root.

Install copies the helper to `/usr/local/lib/t3-elevation/t3-elevation`. From
then on the server runs only that copy as root (`enroll`, `revoke`,
`uninstall`), and only while it and every folder above it are root-owned and
not group- or world-writable; anything the user can write could be swapped
between approval and sudo's exec. Status reports that copy as `helperInstalled`;
while it is false, clients don't offer adding or removing devices, and a failed
`helper` check says why. The first install has no such copy, so it
runs a helper this OS account could have changed, the same trust as typing the
sudo password into T3. That helper is `T3_ELEVATION_HELPER`, else the installed
copy, else the one the build ships (`bundledElevationHelperPath`): the macOS
desktop app carries it and the module under `Resources/t3-elevation/`, outside
the asar because sudo can't exec a file inside one. A build with none reports
`setupUnavailableReason`, and clients disable Set up before the fingerprint.
The release helper's `option_env!` pins fail the build when the signing digest
is missing (`T3_ELEVATION_UNPINNED=1` opts test fixtures out).

The desktop's Touch ID approver (`native/t3-se-sign`) ships beside the helper as its own
bundle, `Resources/t3-elevation/T3 Code.app`: macOS names the Touch ID sheet after
the calling bundle, so a bare binary would read as its file name. Its key is a
CryptoKit Secure Enclave blob in the desktop's userData, one per environment, not a
keychain item, so it needs no entitlements and deleting the file deletes the key.
Main signs only bytes that `decodeElevationPayload` accepts, and closes the sheet
by interrupting the helper when another device answers.

| Command                                                                                                                                       | Result                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3-elevation version`                                                                                                                        | `{ ok, protocol: 1, version }`                                                                                                                                                              |
| `t3-elevation status --user U`                                                                                                                | `{ ok, protocol, platform, checks: [{ id, ok, message }], config \| null, keys: [{ keyId, label, securityLevel, enrolledAt }], plannedChanges: [{ path, summary }], setupOutsideT3: bool }` |
| `t3-elevation install --user U --socket P --key <-\|file> [--window S] [--allow-dev-attestation \| --allow-test-attestation \| --unattested]` | Writes missing files, enrolls the first key. On a TTY it prints the label and comparison code and asks to confirm.                                                                          |
| `t3-elevation enroll ...`                                                                                                                     | See the grammar above; marker line and enrollment object on stdin.                                                                                                                          |
| `t3-elevation revoke --user U (--key-id ID \| --all)`                                                                                         | Removes key files.                                                                                                                                                                          |
| `t3-elevation policy --user U --allow-synced-passkeys on\|off`                                                                                | Changes only that line of a config T3 installed: `managed_elsewhere` for one it didn't, `edited` for one whose bytes differ from `sha256After`.                                             |
| `t3-elevation uninstall --user U`                                                                                                             | Reverts `installed-by-t3.json`.                                                                                                                                                             |

## Server and clients

- The `elevation_request` turn item and the `elevation_request.record` /
  `elevation_request.resolve` internal commands live in
  `packages/contracts/src/orchestrationV2.ts`. They emit `turn-item.updated`,
  like `secret_request`. `resolve` fails unless the item is `pending`, so the
  first answer wins. A waiting item in a live run shows as the thread's
  `pendingRuntimeRequest` with kind `command`.
- A request attributed to no thread, or a capability no live run matches, has
  no turn item. Clients get every pending request, with its payload, from the
  `elevationSubscribe` stream, which also drives the cross-environment banner.
  Clients list requests with no turn item (`turnItemId: null`) at the top of
  the threads list, under their machine, since there is no thread card to
  open.
- Each provider runtime registers its process with its driver, so a request no
  thread claims still names its agent. Cursor runs agents inside the server
  process, so its requests can't be traced to a process and carry no driver.
- The server counts a turn's requests (`series`), because only it sees the
  ones already resolved. A request with no thread counts within its machine
  over the last few minutes instead.
- One entry per request. While the Android app is in front, the request already
  shows in the app, so the native push handler posts nothing for it. Our relay
  marks sudo pushes with `alert_request_kind`, but upstream relays strip it, so
  JS also reports the threads with a waiting request (`setSudoPendingThreads`):
  unmarked alerts for them are dropped, and ones posted before the request
  reached the app are removed.
- Removing a phone revokes through the helper's sudo, which that phone approves
  with the key it is removing. The phone claims the request so it never shows
  as a banner or in the threads list.
- RPC schemas and helpers: `packages/contracts/src/elevation.ts`. Clients
  check the `deviceApproval` environment capability before showing anything.
- Test vectors shared by the Rust, TypeScript and Kotlin tests:
  [`packages/contracts/test-vectors/device-approval.json`](../../packages/contracts/test-vectors/device-approval.json).
