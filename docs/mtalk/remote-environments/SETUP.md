# Multi-Mac Fleet & iOS Setup Runbook

End-to-end guide to install mTalk across multiple Macs (including mixed work/personal networks) and connect your iPhone with **zero hosted mTalk server**, **zero Clerk**, and **no VPN toggling**.

---

## Part 1 — One-Time Account Setup (~3 minutes)

### 1. Create your private config repo (`mtalk-config`)

Open `https://github.com/new?name=mtalk-config&visibility=private` and create the empty private repository.

- This repo holds only non-secret metadata (`profile.json`, `environments/<envId>.json`, `repos.json`).
- Tunnel tokens, Cloudflare API tokens, and DPoP session keys **never** leave local `~/.mtalk/` storage.

### 2. Create one free GitHub App (Device Flow)

Open `https://github.com/settings/apps/new` and configure:

- **GitHub App name:** any unique name (e.g. `<yourhandle>-mtalk-fleet`)
- **Homepage URL:** `https://github.com/markwai/mTalk`
- **Webhook:** **Uncheck Active** (no webhook server needed)
- **Enable Device Flow:** **Check**
- **Repository permissions → Contents:** **Read and write**
- **Where can this GitHub App be installed?** _Only on this account_ (or _Any account_ if sharing)

After creating the app:

1. Copy its public **Client ID** (`Iv23...`) — this is public, not a secret.
2. Install the app on your GitHub account selecting **Only select repositories → `mtalk-config`**.

### 3. Create one scoped Cloudflare API Token

In Cloudflare Dashboard → **My Profile → API Tokens → Create Custom Token**:

- **Account → Cloudflare Tunnel → Edit**
- **Zone → DNS → Edit** (scoped to your domain)

Keep this token in your password manager (used once per Mac when provisioning its tunnel).

---

## Part 2 — Install `/Applications/mTalk.app` on All Macs

### Fast path (build once on your fastest Mac, 5-second install on every other Mac)

1. On your primary/fastest Mac:

   ```sh
   cd ~/Documents/mTalk
   vp run update:mac          # updates this Mac's /Applications/mTalk.app
   vp run release:mac         # uploads mTalk-darwin-arm64.tar.gz + SHA256SUMS to a GitHub Release
   ```

   _(If `release/mac-arm64/mTalk.app` was just built by `update:mac`, skip rebuilding with `scripts/mtalk/publish-mac-release.sh --skip-build`.)_

2. On every other Mac (no Vite+/Node build tools needed):
   ```sh
   curl -fsSL https://raw.githubusercontent.com/markwai/mTalk/main/scripts/mtalk/install-mac-release.sh | sh
   ```

### Alternative: source build on each Mac

```sh
gh repo clone markwai/mTalk ~/Documents/mTalk
cd ~/Documents/mTalk
vp i && vp run update:mac
```

_(Optional)_ If a Mac has unsettled T3 Code threads you want to bring over without touching `~/.t3`:

```sh
vp run migrate:t3
```

---

## Part 3 — Enroll Each Mac (2 steps per Mac)

Open **mTalk → Settings → Environments** on each Mac:

1. **Personal Cloudflare Tunnel:**
   - Choose **Auto-provision via Cloudflare API**.
   - Enter your **Cloudflare API token**, your **base domain** (e.g. `example.com`), and a unique **machine slug** (e.g. `studio`, `laptop`, `mini`).
   - Click **Enable Cloudflare Tunnel**. mTalk creates a single-level subdomain `https://mtalk-<slug>.<domain>` (covered by Cloudflare's free Universal SSL), configures ingress to `http://127.0.0.1:4773`, saves the tunnel token strictly in `~/.mtalk/userdata/secrets/`, and starts `cloudflared`.
   - _(CLI equivalent: `mtalk tunnel setup --api-token <CF_TOKEN> --domain <domain> --slug <slug>`)_

2. **GitHub Fleet Profile (`mtalk-config`):**
   - Enter your public **GitHub App Client ID** (`Iv23...`) and click **Sign in with GitHub**.
   - Enter the 8-character device code in the browser.
   - mTalk auto-discovers `<username>/mtalk-config`, publishes `environments/<envId>.json` (with `cloudflare`, `tailscale`, and `lan` endpoints), and syncs every 5 minutes.
   - _(CLI equivalent: `mtalk profile login --client-id <Iv23...>`)_

_(Optional)_ On a headless or always-on Mac where you want mTalk running even when the Desktop GUI is closed:

```sh
mtalk service install
```

---

## Part 4 — Connect the Whole Fleet in 1 Click

### On each Mac

Open **Settings → Environments → GitHub Fleet Profile** and click **Connect all**:

- Registers every published route per Mac (`LAN` → `Tailscale` → `Cloudflare HTTPS`), so traffic stays local at home and automatically switches to Cloudflare HTTPS away from home.
- Automatically establishes full-access **Peer Links** between Macs, unlocking **Fleet FTS5 cross-Mac search**, **Fleet Repo Catalog**, and **cross-Mac agent delegation** in the same click.

### On your iPhone

1. Build/install mTalk onto your paired iPhone (once from your Mac):
   ```sh
   vp run update:ios
   ```
   _(Pass `EXPO_PUBLIC_MTALK_GITHUB_CLIENT_ID=Iv23...` when building to hide the Client ID input by default.)_
2. Open **mTalk → Add environment → Sign in with GitHub** → enter the 8-character code → tap **Connect all Macs**.
3. Works on home Wi-Fi (LAN) and on 5G with VPN off (Cloudflare HTTPS).

---

## Part 5 — Ongoing Fleet Updates

1. **Primary Mac:** `vp run update:mac && scripts/mtalk/publish-mac-release.sh --skip-build`
2. **Other Macs:** `curl -fsSL https://raw.githubusercontent.com/markwai/mTalk/main/scripts/mtalk/install-mac-release.sh | sh`
3. **iPhone:** `vp run update:ios`
