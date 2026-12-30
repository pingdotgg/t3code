# Shared Software Factory server

A dedicated, Tailscale-only Hub server (`tf-hub-factory`) where the Software Factory runs and where
Braden and the engineers reporting to him collaborate on it—replacing the single-laptop assumption
in [Problem reports and the software factory](./25_problem-reports.md).

## 1. Host and network boundary

- **Host:** Dedicated Ubuntu 24.04 LTS VM `tf-hub-factory` on HQ Proxmox (`tf-hq-pve`,
  8 vCPU, 32 GiB RAM, 200 GiB disk). Placing it at HQ keeps builds, worktrees and agent processes
  off Sentinel's gateway (`tf-ai-02`) and AI cluster minis, and puts it on the same physical LAN
  as the on-prem model hardware arriving in early March.
- **Process layout:** Dedicated OS user `thehub:thehub`, systemd unit `thehub.service`,
  `T3CODE_HOME=/var/lib/thehub`, `T3CODE_WORKFLOWS=/var/lib/thehub/workflows`,
  `T3CODE_HOST=127.0.0.1`, `T3CODE_PORT=4773`. Factory secrets live in `/etc/thehub/factory/`
  (`0700` dir, `0600` files owned by `thehub:thehub`), never in `service.env`.
- **Tailscale-only exposure:**
  - Tailscale tag `tag:hub-factory` (owned by `autogroup:admin`, key expiry disabled).
  - Tailscale ACL group `group:hub-factory` (`braden.jensen@trulyfreehome.com`,
    `bryant.stephens@trulyfree.com`, `michael.holloway@trulyfreehome.com`,
    `katieo@trulyfreehome.com`, `peter.worden@trulyfreehome.com`) granted only `tcp:443`
    (and `tcp:22` for ops). No `autogroup:member` rule, no public IP, no Cloudflare Tunnel.
  - UFW on the VM drops all inbound traffic except on `tailscale0`.
  - `tailscale serve --bg --https=443 http://127.0.0.1:4773` serves
    `https://tf-hub-factory.tail644d52.ts.net` with real tailnet TLS and loopback-injected
    `Tailscale-User-Login` / `Tailscale-User-Name` headers.
- **Team Relay reachability (outbound-only):**
  - The server maintains its outbound WebSocket tunnel to Team Relay
    (`wss://chat.trulyfreehome.com/tunnel/host`, [23_mobile-account.md](./23_mobile-account.md)).
  - Nothing inbound is opened from the internet.

```
  Engineer (Desktop / Web / Mobile)
    ├── on Tailscale ──▶ https://tf-hub-factory.tail644d52.ts.net (tailscale serve → 127.0.0.1:4773)
    └── off Tailscale ─▶ Team Relay (/tunnel/e/<route>/) ──outbound WS──▶ tf-hub-factory (127.0.0.1:4773)

  TruSphere Work (GKE) ──▶ Team Relay (/tunnel/hook/<route>) ──outbound WS──▶ /api/hooks/...
```

## 2. Access model and session identity

Today's Hub server issues sessions with no human identity (`subject: "browser"`), and Team Relay
tunnels are strictly single-owner (`hub_tunnel` keyed by `(person_id, environment_id)` and
`teamrelay.ismykey` accepting only the owner's phone key). A shared server needs verified caller
identity across both routes without weakening single-owner servers.

### Team Relay shared tunnels (`Truly-Free-Inc/team-relay`)

- Add `hub_tunnel_share (owner_person_id, environment_id, subject_type, subject_id)` matching
  `threadShare.ts`'s `person | group` grant model, managed via `teamrelay.sharetunnel`,
  `teamrelay.unsharetunnel` and `teamrelay.listtunnelshares`.
- `GET /tunnel/environments` returns the caller's own tunnels plus tunnels shared with the caller
  (directly or via an active `org_group`, here `hub-factory`), minting a caller-bound route MAC
  over `(ownerPersonId, environmentId, callerPubkey)`.
- `/tunnel/e/<route>/*` verifies the MAC and live authorization (owner or current share member) on
  every request; removing someone from the group or deactivating them emits `ACCESS_CHANNEL` NOTIFY
  and terminates open streams immediately.
- New NIP-86 method `teamrelay.checktunnelkey [environmentId, pubkey]` returns
  `{ allowed, owner, personId, email, displayName, phone }`.
- **Webhook forwarding:** `teamrelay.minttunnelhook [environmentId, hookPath]` mints an
  HMAC-signed `/tunnel/hook/<route>` URL on Team Relay that forwards HTTP webhook deliveries over
  the open `HostTunnel` to `hookPath` (`/api/hooks/...`). This lets TruSphere Work in GKE trigger
  `software-factory-hook` while keeping `tf-hub-factory` strictly Tailscale-only.

### Hub server authentication (`Truly-Free-Inc/t3code`)

Enabled only when `sharedEnvironment` is explicitly turned on in server config/settings (personal
Hub servers keep today's single-owner `mine && phone` behavior untouched):

- **Via Team Relay (`POST /api/team-relay/connect`):** Checks `teamrelay.checktunnelkey` (accepting
  active mobile, desktop, and web keys of authorized group members, not only `phone: true`), issues
  a DPoP-bound Connect credential whose `VerifiedSession.subject` is `user:<email>`, and rechecks
  every 5 minutes so group removal or deactivation revokes active sessions.
- **Via direct Tailscale (`POST /api/auth/tailscale/connect`):** Accepts requests arriving only
  over loopback from `tailscale serve` (rejecting any request carrying Team Relay forwarding
  headers) or verified against `tailscaled`'s local `WhoIs` API, checks `Tailscale-User-Login`
  against the server's authorized member list, and issues a normal DPoP/cookie session with
  `subject: "user:<email>"`.
- **Client parity:** Expose Team Relay tunnel discovery (`packages/client-runtime/src/teamRelayAccount`)
  to desktop and web alongside `apps/mobile` and `apps/mobile-nitro`, so authorized engineers see
  **Software Factory** automatically on every surface without manual pairing links.

## 3. Per-user automatic subscription auth and dedicated factory pool

Modeled on `sentinel-server` (`gateway/viewers_api.py` subscription pool, rest/limit tracking,
audit log, director alerts; `chat/brain.py` per-user identity isolation), adapted to T3's native
multi-instance provider architecture—**no Anthropic API keys and no HTTP credential proxies**.

### Per-user interactive subscriptions

Each authorized engineer gets isolated provider instances provisioned automatically on first
authenticated connect (or on demand):

- **Naming & isolation:** `<driver>-user-<slug>` (for example `claude-user-michael-holloway`,
  `codex-user-michael-holloway`, `antigravity-user-michael-holloway`), each with its own
  `homePath` under `$T3CODE_HOME/provider-homes/users/<slug>/<driver>` (`CLAUDE_CONFIG_DIR` for
  Claude, managed home for Codex, profile dir for Antigravity) and `ownerSubject: "user:<email>"`.
- **First-use setup:** If an engineer's personal instance is unauthenticated, the client surfaces a
  guided sign-in prompt backed by existing `ProviderAuthService` (`claude auth login` paste-code or
  `claude setup-token`, Codex ChatGPT OAuth or `importProfile`, Antigravity OAuth). Credentials
  stay inside that user's isolated home and are never readable by another user's instance.
- **Automatic routing & collaboration:**
  - Provider lists sent to a `user:<email>` session include only that user's own instances plus
    `visibility: "shared"` instances (such as the on-prem model). Other engineers' personal
    instances are hidden and rejected at dispatch time.
  - When engineer B posts into a thread whose stored `modelSelection` names engineer A's personal
    instance, the server automatically remaps the turn to engineer B's matching driver instance
    (preserving model slug and options), or returns a structured `user_provider_auth_required`
    prompt if engineer B has not signed in to that driver yet.

### Dedicated Software Factory subscription pool

Autonomous factory workflows never touch any engineer's personal subscription:

- **Dedicated instances:** One or more `visibility: "factory"` instances (for example
  `claude-factory-1`, `claude-factory-2`, optional `codex-factory-1`), each backed by its own
  isolated home and `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) stored in
  `ServerSecretStore` (or `0600` secret file).
- **Pool routing & failover:** Extends [`ProviderFailover.ts`](../../apps/server/src/provider/ProviderFailover.ts)
  so workflow agent turns (`WorkflowAgentThreads`) resolve a configured pool (`factory/model` or
  `factory/modelPool`), keep sticky affinity per run (preserving prompt cache), skip resting or
  signed-out instances, fail over cleanly on `usage_limit` / `rate_limit` / `overloaded` / `auth`,
  and record structured `subscription_events` rows (matching Sentinel's
  `resting` / `all_resting` / `all_resting_averted` model, never logging tokens).
- **Alerts:** When a dedicated factory subscription signs out or every pooled subscription is
  resting, the server notifies Braden over Ping (deduplicated per rest window).

### Early-March on-prem model swap-in

- Configure the on-prem server (OpenAI-compatible endpoint over Tailscale, such as `llama-server`
  or vLLM) as a `visibility: "shared"` provider instance (for example `onprem-factory` via
  OpenCode/Pi/Codex custom base URL).
- Switching the Software Factory to on-prem requires **no code or server redesign**—only updating
  the workflow store:
  ```sh
  thehub workflow store set factory/model '{"instanceId":"onprem-factory","model":"<model-id>"}'
  ```
- Optional `factory/fallbackModels` retains the dedicated subscription pool as automatic fallback
  (or stays empty to fail closed, per Braden's preference).

## 4. Handoff contract with the Software Factory workflow

Agreed with the Software Factory thread (`automation/software-factory/`):

| Contract item                              | Value on `tf-hub-factory`                                                                                                                                                                                |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OS & service user                          | Ubuntu 24.04 LTS, `thehub:thehub` (`thehub.service`)                                                                                                                                                     |
| `T3CODE_HOME`                              | `/var/lib/thehub`                                                                                                                                                                                        |
| `T3CODE_WORKFLOWS`                         | `/var/lib/thehub/workflows`                                                                                                                                                                              |
| Labs flag                                  | Workflows enabled (`workflowsEnabled: true`)                                                                                                                                                             |
| TruSphere & webhook secrets                | `SOFTWARE_FACTORY_SECRETS_FILE=/etc/thehub/factory/secrets.json` (`0600`)                                                                                                                                |
| GitHub App (`truly-free-software-factory`) | `SOFTWARE_FACTORY_GITHUB_APP_KEY_FILE=/etc/thehub/factory/github-app.pem` (`0600`), plus `SOFTWARE_FACTORY_GITHUB_APP_ID` and `SOFTWARE_FACTORY_GITHUB_INSTALLATION_ID` in `/var/lib/thehub/service.env` |
| Work webhook URL                           | Minted via Team Relay `/tunnel/hook/<route>` forwarding to `t3 workflow hooks` path `/api/hooks/...`                                                                                                     |
| Model selection                            | Workflow store `factory/model` (dedicated pool today; on-prem instance in March)                                                                                                                         |
| Repository checkout                        | `/var/lib/thehub/repos/t3code` registered as a Hub project, id/path in store `factory/project`                                                                                                           |

## 5. Open decisions for Braden

1. **Access scope (decided by Braden):** Initial members are **Braden Jensen, Bryant Stephens,
   Michael Holloway, Katie Oosse, and Peter Worden** (excluding Porsche Pascoe), maintained in
   Tailscale `group:hub-factory` + Team Relay `hub-factory` group with org-chart drift alerts.
2. **Host placement:** Dedicated Ubuntu 24.04 VM (`tf-hub-factory`) on HQ Proxmox (`tf-hq-pve`).
   _Strongest case against:_ Cannot run macOS DMG/auto-update checks locally (those stay in GitHub
   Actions) and depends on HQ uptime, unlike a private GCP VM—though HQ puts it right next to the
   March on-prem GPU hardware with zero cloud spend.
3. **Interactive use of the dedicated factory subscription:** Reserve the dedicated pool for
   autonomous factory workflows only (engineers use their own personal subscriptions interactively).
   _Strongest case against:_ Allowing engineers to pick the dedicated pool interactively avoids
   stalling an incident if someone's personal plan hits its 5-hour limit.
4. **Dedicated pool size:** Start with 1–2 dedicated Claude subscriptions via `claude setup-token`
   (plus optional Codex fallback). _Strongest case against:_ A single subscription is simpler to
   maintain until real factory volume hits 5-hour limits.
5. **On-prem fallback policy (March):** Automatically fall back from on-prem to the dedicated
   factory subscription pool on outage/overload. _Strongest case against:_ Silent fallback can mask
   an on-prem outage and consume dedicated subscription quota; failing closed surfaces outages
   immediately.
6. **Per-user first-time auth UX:** Auto-provision isolated per-user instances and guide each
   engineer through one-time in-app sign-in (`ProviderAuthService` / Codex profile import).
   _Strongest case against:_ Requires one ~30 s sign-in per provider per engineer instead of
   copying local laptop OAuth credentials automatically (which adds cross-machine token risk).
7. **Infrastructure & Tailscale ACL go-ahead:** Approval to apply the `group:hub-factory` /
   `tag:hub-factory` Tailscale ACL addition and create the `tf-hub-factory` VM on `tf-hq-pve`.
