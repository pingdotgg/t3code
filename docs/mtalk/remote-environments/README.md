# Remote Environments

> **Status:** Implemented — Phases 1–4 shipped across Server, CLI, Web/Desktop, Mobile, and SSH. See [SETUP.md](SETUP.md) for the step-by-step Multi-Mac Fleet & iOS setup runbook.

## 1. Problem & Goal

mTalk strips T3 Connect (cloud relay) and Clerk by design. A real personal fleet often spans **mixed networks**—for example, some Macs on a work Tailscale tailnet, another Mac outside that tailnet, and an iPhone that is frequently off-VPN on cellular or Wi-Fi. Because **iOS allows only one active VPN profile at a time**, any pure-VPN solution breaks or forces constant VPN toggling across split networks.

At the same time, T3 Connect's UX—_sign in once, automatically discover every machine, and connect from anywhere without manually copying pairing codes_—is the bar to match, without running a central mTalk account service or cloud relay.

**Goal:** Build a zero-server, self-serve remote environment workflow that:

1. Works across mixed networks (work Tailnet Macs, non-Tailnet Macs, VPS hosts, and iPhone with VPN on or off).
2. Matches the _"sign in → all my machines appear and connect"_ UX with **no hosted mTalk account or relay server**.
3. Keeps all secrets strictly local per machine (`~/.mtalk/`) and syncs only a tiny, secret-free fleet config file (`~1–3 KB`) across devices.
4. Is self-serve for any future mTalk user bringing their own GitHub account and Cloudflare domain.
5. Coexists cleanly with side-by-side T3 Code (`~/.t3`, port `3773`, Tailscale Serve `443`) and stays public-repo safe (never committing domains, emails, or machine names).

---

## 2. Current State Audit (What Exists in mTalk Today)

### Host Exposure & Runtime

| Mechanism                                    | Where it lives                                                                                                     | Current state                                                                                                                                       | Gaps / friction                                                                                                                                        |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Cloudflare Tunnel runner (`cloudflared`)** | `apps/server/src/cloud/ManagedEndpointRuntime.ts`, `ConnectReachability.ts`                                        | Battle-tested `cloudflared` process supervisor, readiness watchdog, HTTP/2 half-open recovery, and 530 restart logic already exist in the codebase. | Currently coupled to T3 Connect relay allocations instead of a local user-owned tunnel token.                                                          |
| **Tailscale Serve HTTPS**                    | `apps/desktop/src/backend/DesktopServerExposure.ts`, `tailscaleEndpointProvider.ts`, `apps/server/src/cli/pair.ts` | Proxies `https://<host>.<tailnet>.ts.net[:port]` → `http://127.0.0.1:4773`.                                                                         | Default Serve port `443` collides with T3 Code. `packages/tailscale` only reads `Self`, ignoring `Peer`. Doesn't bridge split tailnets or VPN-off iOS. |
| **LAN / Direct HTTP**                        | `DesktopServerExposure.ts`, `apps/server/src/environment/DirectEndpoints.ts`                                       | Advertises `http://<lan-ip>:4773`. Ranked ahead of `tailnet`/`public` in `packages/client-runtime/src/connection/routes.ts`.                        | Great as an automatic home fast-path, unusable off-LAN.                                                                                                |
| **Headless Boot Service**                    | `apps/server/src/cli/service.ts`, `apps/server/src/cloud/bootService.ts`                                           | Already isolated to `com.markwai.mtalk.service` (`launchd` / `systemd` / Task Scheduler).                                                           | Ready to reuse for always-on Macs/VPS hosts.                                                                                                           |

### Client Onboarding & Transport

| Path                                  | Surfaces                                                                           | Current state                                                                                                    | Gaps / friction                                                                                                                                                                    |
| ------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Remote Link (Host + Pairing Code)** | Desktop, Web, Mobile (`AddEnvironmentDialog.tsx`, `ConnectionsNewRouteScreen.tsx`) | Multi-route failover (`loopback → lan → tailnet/vpn → public → ssh`) and auto-renewing DPoP tokens already work. | Manual copy-paste per machine; leftover T3 Connect / `t3 auth pairing create` strings in UI and `cli/pair.ts`.                                                                     |
| **SSH-Managed Tunnel**                | Desktop only (`packages/ssh/src/tunnel.ts`)                                        | Autocompletes `~/.ssh/config` & `known_hosts` and auto-mints pairing credentials.                                | **Broken for mTalk isolation:** hardcodes `DEFAULT_REMOTE_PORT = 3773`, `HOME/.t3` paths, and downloads nonexistent `t3-0.0.1-*.tar.gz` archives from `github.com/markwai/t3code`. |
| **Peer Links & Transitive Pairing**   | Server + Clients (`apps/server/src/peer/PeerClientPairing.ts`)                     | Full-access Peer Links (also used by mTalk Fleet) can mint one-time pairing codes for linked machines.           | Still requires initial manual link setup per machine.                                                                                                                              |

---

## 3. Options Considered

### A. Network Transport (Reaching Mixed-Network Fleet + VPN-Off iPhone)

| Option                                                                                                       | Works across split Tailnets + VPN-off iPhone?                                                 | Server to host?                                             | Trade-offs                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Personal Cloudflare Tunnel (`cloudflared`) per Mac** _(+ auto-learned LAN & optional Tailscale routes)_ | **Yes** (plain HTTPS through Cloudflare's free edge; no VPN slot needed)                      | **No** (free Zero Trust tier allows up to 1,000 tunnels)    | Requires a personal domain on Cloudflare DNS. Must use **1-level subdomains** (`mtalk-<slug>.<yourdomain>`) so Cloudflare's free Universal SSL applies (2-level `a.mtalk.<domain>` requires $10/mo Advanced Cert Manager). |
| **2. Tailscale Serve HTTPS + `Tailscale-User-Login` identity**                                               | **No** (single tailnet only; iOS allows only one active VPN at a time; fails when VPN is off) | **No**                                                      | Awesome when _every_ device shares one personal tailnet (zero domain, zero pairing codes via `Tailscale-User-Login` on loopback), but cannot bridge a work-tailnet / non-work-tailnet split fleet.                         |
| **3. Tailscale Node Sharing**                                                                                | Partially                                                                                     | **No**                                                      | Shares a personal node into a work tailnet, but subject to work Tailnet ACLs and mixes personal/work accounts.                                                                                                             |
| **4. SSH Port-Forward Tunnel**                                                                               | **No** (Desktop only; drops on sleep/roam)                                                    | **No**                                                      | Essential fallback for non-tunnel VPS boxes once fixed for `~/.mtalk` / `4773`, not viable as primary transport for iOS.                                                                                                   |
| **5. Full Self-Hosted T3 Connect Relay**                                                                     | **Yes**                                                                                       | **Yes** (Cloudflare Worker + Durable Objects + OAuth + DNS) | High ops overhead; only needed for iOS APNs push notifications or public guest links.                                                                                                                                      |

### B. Discovery, Login & Config Sync (Replacing Clerk + Relay Directory)

| Option                                                                                                   | Server to host? | Self-serve for any user?                | Scales to preferences & fleet tasks? | Trade-offs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------- | --------------- | --------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Local-first cache + Private GitHub Config Repo (`<user>/mtalk-config`) via GitHub App Device Flow** | **No**          | **Yes**                                 | **Yes**                              | Extensible multi-file git repo (`profile.json`, `environments/<id>.json`, `repos.json`, future `preferences.json` / `tasks.json`). One file per machine eliminates write races. Cached locally on every Mac & iPhone and synced periodically via GitHub REST API (no `git` binary needed on iOS). GitHub App Device Flow scopes access strictly to **Only select repositories → `mtalk-config`** (zero access to code repos), needs no client secret, auto-rotates refresh tokens (`ghr_`), and auto-discovers the config repo via `/user/installations`. |
| **2. Fine-grained PAT or Classic OAuth App**                                                             | **No**          | **Yes**                                 | Yes                                  | Rejected to keep one clean auth path: PATs require manual copy-paste onto iOS and expire periodically; classic OAuth `repo` scope grants overly broad access to all private repos.                                                                                                                                                                                                                                                                                                                                                                        |
| **2. Private GitHub Gist (`mtalk-fleet.json`)**                                                          | **No**          | **Yes**                                 | Limited                              | Simpler for a single JSON file (`read:user gist` scope), but flat/single-file structure causes write races across Macs and gets cramped once preferences, repo catalogs, widgets, and fleet task assignments are added.                                                                                                                                                                                                                                                                                                                                   |
| **3. Hosted "mTalk Account" / Personal Cloudflare Worker**                                               | **Yes**         | Harder (each user must deploy a Worker) | Yes                                  | Adds server infra to host/maintain; only needed if adding APNs background push notifications or live server-side presence.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **4. Manual pairing / QR only**                                                                          | **No**          | **Yes**                                 | No                                   | High friction across multiple Macs and iOS.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

---

## 4. Decision

We will build a **zero-server, local-first + Private GitHub Config Repo + Personal Cloudflare Tunnel** architecture, while keeping **LAN** (automatic fast-path), **Tailscale Serve** (optional route), and **SSH** (VPS fallback) working cleanly underneath mTalk's existing multi-route engine.

### 1. Concept of a "User" Without a Server (Local Secrets + Synced Config Repo)

In mTalk, a **User** is defined by their **GitHub identity + their private Config Repo** (e.g. `<user>/mtalk-config`), cached locally on every device and synced periodically—no hosted "mTalk account" server required:

- **Strictly local per machine (`~/.mtalk/`, never committed to the config repo):**
  - That machine's `cloudflared` **tunnel token** (only that machine needs it).
  - Optional scoped **Cloudflare API token** (used only during 1-command tunnel provisioning).
  - Local **owner identity** (`ownerGithubId` numeric ID — never hardcoded in mTalk's source repo).
  - Local **DPoP session credentials** per connected environment.
- **Synced User & Fleet Config Repo (`<user>/mtalk-config`, zero secrets, cached locally & synced periodically):**
  - Clean multi-file layout so machines never clobber each other and future mTalk features plug in naturally:
    ```text
    profile.json                 # user identity metadata, base domain, sync defaults
    environments/<envId>.json    # one file per machine (label, platform, endpoints, updatedAt)
    repos.json                   # Fleet Repo Catalog (already supported by mTalk Fleet)
    preferences.json             # (future) synced UI, provider, & sidebar widget preferences
    tasks.json                   # (future) fleet task assignments, schedules, & machine roles
    ```
  - Example `environments/<envId>.json`:
    ```json
    {
      "version": 1,
      "environmentId": "...",
      "label": "Workstation A",
      "platform": "darwin",
      "endpoints": [
        { "kind": "cloudflare", "url": "https://mtalk-node-a.example.com" },
        { "kind": "tailscale", "url": "https://node-a.tailnet.ts.net:4774" },
        { "kind": "lan", "url": "http://192.168.1.42:4773" }
      ],
      "updatedAt": "2026-12-03T19:00:00Z"
    }
    ```
  - **Conflict-free & offline-resilient:** Each Mac only writes its own `environments/<envId>.json`; all clients (Macs and iPhone) read via GitHub's REST Contents API, cache locally on disk, work offline from the cache if GitHub is unreachable, and sync periodically (plus on startup and manual refresh).
  - **Future-ready without overbuilding now:** In this workstream we only implement `profile.json` and `environments/<envId>.json` (and align with `repos.json`), while leaving the repo structure ready for upcoming workstreams (usage reporting, PR sidebar, proxy config, and fleet task assignment).

### 2. Self-Serve Per-Mac Cloudflare Tunnel (`cloudflared`)

- One named Cloudflare Zero Trust Tunnel per Mac on a **single-level subdomain** (`mtalk-<slug>.<yourdomain>`) for free Cloudflare Universal SSL.
- Reuse mTalk's existing `cloudflared` process supervisor and reachability watchdog (`ManagedEndpointRuntime.ts` / `ConnectReachability.ts`), fed from local `~/.mtalk/` tunnel config instead of T3 Connect.
- Provide a 1-command setup (`mtalk tunnel setup` + Settings UI) that accepts either:
  - **Automated:** a scoped Cloudflare API token (`Account: Cloudflare Tunnel: Edit` + `Zone: DNS: Edit`) + domain + slug → creates the tunnel, DNS CNAME, and ingress rule (`http://127.0.0.1:4773`) automatically, OR
  - **Manual token:** paste an existing Cloudflare Zero Trust tunnel token + hostname created in the Cloudflare dashboard.

### 3. Direct GitHub Sign-In & Auto-Discovery (Desktop, Web, Mobile)

- **Single auth path — GitHub App Device Flow:** Users sign in with a GitHub App (`Repository Contents: Read & Write`, Device Flow enabled, no client secret). First-time setup uses a guided 2-click flow (pre-filled private `mtalk-config` creation link + install app on **Only select repositories → `mtalk-config`**). Every subsequent Mac or iPhone simply runs Device Flow (`ghu_` 8-hour access token + auto-rotating 6-month `ghr_` refresh token without client secret) and auto-discovers `<username>/mtalk-config` via `GET /user/installations` → `GET /user/installations/{id}/repositories`.
- On sign-in, the client syncs `environments/*.json` from the user's private config repo into its local cache and lists all fleet environments automatically.
- Connecting to an unpaired environment sends the client's GitHub access token + DPoP proof to `POST /api/mtalk/fleet-auth/exchange` over HTTPS:
  - The remote Mac verifies the token directly against `https://api.github.com/user` and checks `user.id === localOwnerGithubId`.
  - Optional toggle: `requireDeviceApproval` (default off for personal single-owner fleets, or on to require 1-click approval on an already-trusted device).
  - Returns a standard auto-renewing **DPoP mTalk session**; from then on, GitHub is not in the connection path at all.
- Client saves all advertised routes (`LAN` → `Tailscale` → `Cloudflare HTTPS`) into mTalk's existing multi-route catalog so home traffic stays local on LAN and off-LAN/iPhone traffic seamlessly uses the Cloudflare Tunnel.

### 4. Supporting Hygiene & Fallbacks

- **Fix SSH tunnel isolation (`packages/ssh/src/tunnel.ts`):** Update default port `3773 → 4773`, state/runtime dirs `~/.t3 → ~/.mtalk`, and prefer an installed `mtalk` binary on the remote host instead of downloading nonexistent upstream `t3` tarballs.
- **Clean up stale T3 Connect / `t3` pairing UI copy** in `AddEnvironmentDialog.tsx` and `apps/server/src/cli/pair.ts`.
- **Keep Tailscale Serve working** (defaulting mTalk to port `4774` or falling back when `443` is held by T3 Code).

---

## 5. Implementation Plan

All new mTalk code lives in fork-only directories (`apps/server/src/mtalk/`, `packages/contracts/src/mtalk/`, `packages/client-runtime/src/mtalk/`, `apps/web/src/mtalk/`, `apps/mobile/src/mtalk/`) with thin hooks in upstream files.

### Phase 1 — Personal Cloudflare Tunnel Runtime & CLI Setup

- [x] Added `apps/server/src/mtalk/remote/CloudflareTunnelService.ts` wrapping `ManagedEndpointRuntime` / `cloudflared` using local `~/.mtalk/` tunnel config (`mtalk-tunnel.json`) and `ServerSecretStore` (`mtalk-cloudflare-tunnel-token`).
- [x] Added `mtalk tunnel setup` / `status` / `remove` CLI commands in `apps/server/src/mtalk/remote/cli.ts` (supporting both Cloudflare API auto-provisioning for free-SSL single-level `mtalk-<slug>.<yourdomain>` and manual tunnel tokens).
- [x] Exposed Cloudflare Tunnel status & setup controls in Desktop/Web `Settings → Environments` (`apps/web/src/mtalk/RemoteFleetPanel.tsx`).

### Phase 2 — Local-First User Profile & Private GitHub Config Repo Sync

- [x] Added `packages/contracts/src/mtalk/remote.ts` for `profile.json`, `environments/<envId>.json`, tunnel/profile WS RPCs, and `/api/mtalk/fleet-auth/exchange`.
- [x] Implemented pure GitHub App Device Flow + silent `ghr_` token refresh + `/user/installations` auto-discovery + Contents API sync in `packages/shared/src/mtalk/githubApp.ts`.
- [x] Implemented `apps/server/src/mtalk/remote/FleetProfileService.ts` and `mtalk profile login` / `status` / `logout` CLI commands: publishes `environments/<envId>.json` (`cloudflare`, `tailscale`, `lan`) and syncs periodically into `~/.mtalk/userdata/mtalk-profile.json`.
- [x] Implemented `POST /api/mtalk/fleet-auth/exchange` in `apps/server/src/mtalk/remote/FleetAuthHttp.ts`: verifies GitHub token against `api.github.com/user` (`id === ownerGithubId`) and mints a short-lived one-time pairing credential exchanged for a standard DPoP session.

### Phase 3 — Client Auto-Discovery UI (Desktop, Web, Mobile)

- [x] Added `packages/client-runtime/src/mtalk/remote.ts` RPC atoms and `sortPublishedEndpoints` (`lan` → `tailscale` → `cloudflare`).
- [x] Added **GitHub Fleet Profile** sign-in & synced machine connect UI in Desktop/Web (`apps/web/src/mtalk/RemoteFleetPanel.tsx`) and Mobile (`apps/mobile/src/mtalk/GitHubFleetSection.tsx` inside `ConnectionsNewRouteScreen.tsx`), registering all published routes into the multi-route catalog.

### Phase 4 — SSH Isolation Fix & Polish

- [x] Fixed `packages/ssh/src/tunnel.ts` (`DEFAULT_REMOTE_PORT = 4773`, `~/.mtalk` state/runtime paths, prefers installed `mtalk` binary on `PATH` or `~/.local/bin/mtalk`, updated `markwai/mTalk` URL) and aligned SSH test fixtures.
- [x] Cleaned up leftover `t3 auth pairing create` / T3 Connect hints in `AddEnvironmentDialog.tsx`, `ConnectionsNewRouteScreen.tsx`, and `apps/server/src/cli/pair.ts`.
- [x] Added unit tests in `apps/server/src/mtalk/remote/Remote.test.ts` and verified lint, typecheck across all 7 touched packages, and `vp run check:mtalk`.
