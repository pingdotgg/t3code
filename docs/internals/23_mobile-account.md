# Mobile account and Team Relay tunnel

In The Hub's mobile apps a person signs in with TruSphere, and their own machines appear with
everything on them. There is no pairing code or address. This page is the contract between four
repos' worth of code: the phone, The Hub server, [team-relay](https://github.com/Truly-Free-Inc/team-relay)
and TruSphere. T3 Connect ([06](06_t3-connect.md)) does the same job upstream with Clerk and
Cloudflare; The Hub builds have neither, so the Team Relay fills both roles.

## Boundaries

- **TruSphere** proves who the person is, once, at sign-in.
- **Team Relay** owns the account: which keys belong to which person, whether they are active, and
  which of that person's Hub servers are connected. It carries traffic. It does not decide what a
  client may do on a server.
- **The Hub server** decides who gets in. It asks the relay whether a phone's key belongs to its
  own person, then issues its normal device-bound session.
- **The phone** holds its own Nostr key and DPoP key in secure storage. It never holds a Google or
  TruSphere token after sign-in finishes.

The relay terminates TLS, so it can read tunnelled traffic, as it can channel messages. Making the
tunnel end-to-end encrypted would be a separate change on both ends.

## Sign-in

1. The phone makes a new Nostr key, `state`, `clientSessionId` and an S256 PKCE verifier, and opens
   `{truSphere}/api/v1/auth/relay/start` in the system browser with `purpose=bind`,
   `transport=mobile_scheme`, `envId=phone`, `pubkey`, `nonce`, `state`, `clientSessionId`,
   `code_challenge`, `code_challenge_method=S256` and `return=<app scheme>://auth/trusphere-return`.
2. TruSphere returns a single-use code to that link. Only a code is ever in a URL.
3. The phone posts `{code, state, clientSessionId, code_verifier}` to `/auth/relay/exchange`, signed
   with NIP-98 by the new key, and gets a Google ID token whose nonce names that key.
4. The phone posts `{idToken, client: "phone"}` to the relay's `/auth/google`, which binds the key
   to the person, marked as a phone's, and forgets the token.

The code is bound twice: to the verifier, and to a signature by the phone's key.

There is no refresh token. The key is the credential and stays valid until it is revoked. Signing
out calls `teamrelay.revokemykey`, deletes the Nostr key, and removes every environment the account
added. Each sign-in uses a new key, because the relay never re-enables a revoked one. Any relay
answer that says the key is unknown, revoked or inactive signs the phone out the same way.

The DPoP key stays. It names the installation, not the account: computers paired by link bind their
sessions to it too, and deleting it would lock the phone out of them.

The phone saves whose data it holds before that person's first sign-in finishes, and forgets it only
once cleanup has succeeded. Nobody else can sign in until then, and cleanup runs again at the next
launch. A phone nobody signed in on has no owner, so opening the app signed out must not clean up:
someone who only pairs by link still has Messaging choices and drafts there.

## Relay endpoints

All are off (404) unless the relay runs with `TUNNEL=on`. "Signed" means a NIP-98 header, checked
for replay, from an active person's own key. Bot and host keys are refused.

| Endpoint                                                                                   | Caller             | Result                                                                                              |
| ------------------------------------------------------------------------------------------ | ------------------ | --------------------------------------------------------------------------------------------------- |
| `GET /tunnel/host` (upgrade), headers `x-hub-environment`, `x-hub-label` (percent-encoded) | Hub server, signed | The tunnel socket                                                                                   |
| `GET /tunnel/environments`                                                                 | phone, signed      | `{environments: [{environmentId, label, httpBaseUrl, online, linkedAt}]}`, the caller's person only |
| `DELETE /tunnel/environments/<environmentId>`                                              | either, signed     | Forgets one of the caller's own                                                                     |
| `* /tunnel/e/<route>/<path>`                                                               | phone              | Forwarded to the machine                                                                            |
| admin method `teamrelay.ismykey [pubkey]`                                                  | person key         | `{mine, phone}`: an active key of the caller's own person, and whether a phone's sign-in bound it   |
| admin method `teamrelay.revokemykey []`                                                    | person key         | Revokes the calling key                                                                             |

Tunnel records are keyed by **(person, environmentId)**, never by environment id alone, so someone
who registers another person's environment id only creates a record on their own account.

`route` is `base64url(environmentId) . pubkey . base64url(HMAC-SHA256(key, "team-relay-route-v1\n" + environmentId + "\n" + pubkey))`,
with a key derived from the relay secret. It names one phone key and one environment, and the relay
only gives it to that phone. On every request the relay checks the MAC, resolves the key to an
active person, and looks up **that person's** tunnel. Revoking a key or deactivating a person ends
open streams on every instance through the existing access NOTIFY. A bad route and someone else's
machine get the same 404; the caller's own offline machine gets 503 with `x-hub-tunnel: offline`.

The relay runs several instances. The tunnel row stores the instance holding the socket. An
instance that receives a request for a tunnel it does not hold forwards it there once, with a
header authenticated by the relay secret.

## Tunnel frames

Binary WebSocket messages: one type byte, a big-endian uint32 stream id, then the payload. The relay
allocates ids. `DATA` payloads are at most 64 KiB.

| Type       | Direction     | Payload                                                                                                                     |
| ---------- | ------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1 `OPEN`   | relay to host | JSON `{method, path, headers: [name, value][], upgrade, prefix, clientIp}`; `path` excludes `prefix` and includes the query |
| 2 `HEAD`   | host to relay | JSON `{status, headers: [name, value][]}`; 101 accepts an upgrade                                                           |
| 3 `DATA`   | both          | Bytes: a body, or raw socket bytes after a 101                                                                              |
| 4 `END`    | both          | Empty; the sender is done sending                                                                                           |
| 5 `RESET`  | both          | JSON `{reason}`; the stream is gone                                                                                         |
| 6 `WINDOW` | both          | uint32 more bytes the receiver will accept                                                                                  |

Each direction of each stream starts with 262144 bytes of `DATA` credit. `HEAD` and `OPEN` cost
none. A sender without credit stops reading its source, so one slow phone cannot fill memory or
stall other streams.

## The Hub server

The server keeps the tunnel open while it is signed in to the relay, `teamRelayRemoteAccess` is on
(the default) and the relay offers tunnels. It forwards streams to its own HTTP listener with the
original `Host`, `x-forwarded-proto: https`, `x-forwarded-for` set to `clientIp` and
`x-forwarded-prefix` set to `prefix`, replacing any the client sent. `x-forwarded-for` matters: the
listener sees a loopback peer, and the header is what stops it being treated as local.

DPoP and NIP-98 checks compare against the URL the phone signed, so they add `x-forwarded-prefix`
back to the path. Routing does not see the prefix.

`POST /api/team-relay/connect` with `{environmentId, clientProofKeyThumbprint}`, NIP-98 signed by the
phone's Nostr key, returns `{environmentId, credential, expiresAt}`. The server checks the signature,
URL, body hash, replay and that it is the environment named, then asks the relay
`teamrelay.ismykey`. Anything but `mine` and `phone` both true, including no answer, is refused. The
person's other servers hold keys of theirs too, and one that is broken into must not open the rest.
The endpoint also answers on the local network, so it checks `teamRelayRemoteAccess` itself. The credential comes from `issueConnectCredential`, so it is one-use, bound to
the phone's DPoP key, follows `requireConnectDeviceApproval`, and shows up in the existing device
list, where it can be revoked.

The server remembers which key opened which phone's access and asks the relay about it again every
few minutes. A key the relay disowns, the relay turning away the server's own key, another account or
relay, or turning phone access off ends those sessions. A session the same phone got from a pairing
link is a separate grant and stays.

Whoever chooses the relay, the TruSphere address or the account chooses whose phones get in. Those
settings, the sign-in calls, key rotation and adding a key therefore need `access:write`, not
`settings:write`.

## The phone

A Team Relay implementation of `ManagedRelayClient` lives in `packages/client-runtime`, and both
mobile apps use it when the build has no Clerk configuration. `listEnvironments` reads
`/tunnel/environments`; `connectEnvironment` calls the server's connect endpoint through the tunnel.
Discovery, adoption, sign-out cleanup and thread lists then work as they do for T3 Connect. The
managed session's `accountId` is the relay person id, and its token reader returns a constant,
because requests are signed instead.

Tunnel base URLs have a path. Code that joins an environment URL uses `environmentEndpointUrl`,
which keeps the base path; setting `url.pathname` or resolving `/x` against the base drops it.

Ping and Bots are read from a connected environment with a Team Relay account, so they need
one of the person's machines online. Tabs with nothing behind them are hidden.
