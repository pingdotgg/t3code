# Relay-trusted TruSphere binding: shared contract (2026-12-15)

Decision (Braden, 2026-12-15): TruSphere trusts the team relay's word for which person a TruCode
server key belongs to, so a person signed in to Messaging is connected to TruSphere without a
second Google sign-in. Braden heard the case against (the relay becomes a path into TruSphere) and
chose this. The Google bind path (`POST /api/v1/kev/bind`) stays as it is.

Each repo's PR copies this file into its docs (team-relay: `docs/trusphere-attestation.md`;
trusphere: `apps/api/src/services/trucode/RELAY_TRUST.md`; t3code: `docs/operations/trusphere-relay-trust.md`).

## Parties

- **Relay** (Truly-Free-Inc/team-relay): knows each person's verified Google email, role and device keys.
- **TruCode server** (Truly-Free-Inc/t3code): holds the person's relay key (`team-relay-nostr-key`).
- **TruSphere** (Truly-Free-Inc/trusphere): issues the binding token TruCode already sends as `X-Kev-Binding`.

## 1. Relay: attestation key

- A dedicated secp256k1 (Nostr) key used for nothing but attestations. Not the relay's other keys.
- Its x-only hex pubkey is published in the relay's NIP-11 document as `trusphere_attestation_pubkey`.
- Rotation: TruSphere pins a list, so a new key can be added before the old one is removed.

## 2. Relay: RPC `teamrelay.attest`

- Called the same way as the existing `teamrelay.*` RPCs, authenticated as the caller's key.
- Params: `[audience]`, where `audience` is TruSphere's https origin, e.g. `https://trusphere.trulyfree.com`.
  The relay only signs for origins in its config list `TRUSPHERE_ATTESTATION_AUDIENCES`; others: error code `ATTEST_AUDIENCE_REFUSED`.
- Allowed callers: a person's own device key, person active, role `member` or `admin` (or higher).
  Refused with a stable error code: guests (`ATTEST_GUEST`), bots and bot hosts (`ATTEST_NOT_PERSON`),
  inactive/removed people (`ATTEST_INACTIVE`), unknown keys (`ATTEST_UNKNOWN_KEY`).
- Returns a signed Nostr event (JSON), signed by the attestation key:
  - `kind`: 27241
  - `created_at`: now (unix seconds)
  - `content`: `""`
  - `tags`:
    - `["p", <caller key hex>]`
    - `["email", <person's verified Google email, lowercase>]`
    - `["role", <relay role>]`
    - `["aud", <audience origin>]`
    - `["exp", <created_at + 300>]`
    - `["relay", <relay public wss URL>]`
- Logged (no secrets): caller key, email, audience, outcome.

## 3. TruSphere: `POST /api/v1/trucode/bind-relay`

- Request signed with NIP-98 by the TruCode server's relay key (same signing as `/kev/bind`).
- Body: `{ "attestation": <event from step 2>, "deviceLabel"?: string }`.
- Checks, all required, else 401/403 with a stable `code`:
  1. NIP-98 valid for this URL/method/body; signer = `p` tag (`RELAY_TRUST_KEY_MISMATCH`).
  2. Attestation signature valid and its pubkey in env `TRUCODE_RELAY_ATTESTATION_PUBKEYS`
     (comma-separated hex; empty/unset means the route answers 503 `RELAY_TRUST_NOT_CONFIGURED`) (`RELAY_TRUST_BAD_ATTESTATION`).
  3. `kind` 27241, `aud` equals this TruSphere's public origin, `exp` in the future and at most 300 s after
     `created_at`, `created_at` within 120 s clock skew (`RELAY_TRUST_EXPIRED` / `RELAY_TRUST_BAD_ATTESTATION`).
  4. `email` maps to an active TruSphere employee user (not a guest, not a bot user) (`RELAY_TRUST_NO_USER`).
  5. Flag `trucode.relay_trust.enabled` on for that user; else 503 `RELAY_TRUST_DISABLED`.
     This route is NOT gated by `kev.proxy.enabled`.
- On success: create a binding in the same store `/kev/bind` uses (so `X-Kev-Binding` works everywhere it
  does today, including the Work routes), with source `relay`, the device label, and **7-day** expiry.
  Reply exactly like `/kev/bind`: `{ success: true, data: { bindingToken, expiresIn } }`.
- Renewal: the same route with a fresh attestation (TruCode does this automatically).
- Bindings from either source stay revocable through the existing `/kev/devices` listing.
- Audit-log every bind (user, key, source `relay`, relay URL, device label, outcome). Never log tokens.
- Check: the routes Work calls must accept a binding without requiring `kev.proxy.enabled`. If any
  TruCode-signed route other than `/kev/bind` and `/kev/systemone` checks the Kev flag, fix that too.

## 4. TruCode server

- After a successful relay sign-in, at startup, and whenever the binding is missing, expired,
  for a different key/TruSphere URL, or within the renewal window (for relay-sourced bindings: last 2 days):
  call `teamrelay.attest` with TruSphere's origin, then `POST /api/v1/trucode/bind-relay`; store the result
  in the existing `kev-trusphere-binding` secret.
- Failures are reported, never swallowed: keep the last outcome with its reason (relay refused + code,
  TruSphere refused + code, unreachable, not configured) and show it in Settings → Messaging → TruSphere connection.
- The Connect to TruSphere button tries relay trust first; if TruSphere answers `RELAY_TRUST_DISABLED` or
  `RELAY_TRUST_NOT_CONFIGURED`, or the relay answers an `ATTEST_*` refusal, it falls back to the existing Google sign-in.
- Fix: the browser page for a TruSphere-only connect must not say "Team Relay sign-in didn't finish";
  say "TruSphere connection didn't finish".
- Bots never use this path (bot keys are refused by the relay anyway).

## Rollout

Relay and TruSphere to stage first; verify end to end on stage; then prod with Braden's OK. Turn on
`trucode.relay_trust.enabled` for Braden only first.
