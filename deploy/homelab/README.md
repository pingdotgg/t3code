# CabriCode Homelab Stack (Control Plane + Dedicated Agent Box + Proxmox T3OS Sandboxes)

Minimal 3-node local setup for running CabriCode Cloud reachable from anywhere (including your phone)
with isolated agent boxes and local CI, without tying up a Windows workstation.

## Architecture

1. **Control Plane (e.g., spare low-power laptop with 12 GB RAM)**
   - Runs `deploy/docker-compose.yml` with `COMPOSE_PROFILES=cloudflared` (zero open router ports,
     works behind home NAT, built-in laptop battery acts as a UPS for Postgres).
   - Never runs autonomous coding agents.
2. **Primary Always-On Agent Worker (e.g., dedicated Linux box / ROG Ally Z1 Extreme)**
   - Keeps its existing Linux install with T3OS-style keep-awake, raised `inotify` limits, and zram.
   - Runs `cabricode` linked to your Control Plane + native harness sync (`cabricode harness sync`) +
     `act` for pre-push local CI.
3. **Disposable Sandboxes & Ephemeral CI (e.g., desktop with Proxmox VE)**
   - Runs `pingdotgg/t3os` inside snapshotted Proxmox VMs (instant rollback if an agent breaks the OS).
   - Isolated via Proxmox firewall (`proxmox-sandbox-firewall.fw`) so passwordless-root agents
     cannot reach your home LAN or Control Plane Postgres.

---

## Step 1 — Control Plane (`CabriCode Cloud` behind Cloudflare Tunnel)

On your always-on Control Plane Linux machine (Ubuntu Server / Debian + Docker + Compose):

```bash
git clone https://github.com/ElCabrii/CabriCode.git
cd CabriCode/deploy
cp .env.example .env
chmod 600 .env
```

Fill in `deploy/.env`:

```dotenv
CLOUD_DOMAIN=cloud.example.com
CABRICODE_ADMIN_DOMAIN=admin.example.com
TUNNEL_BASE_DOMAIN=example.com

POSTGRES_PASSWORD=<openssl rand -hex 32>
BETTER_AUTH_SECRET=<openssl rand -hex 32>
CABRICODE_BOOTSTRAP_SECRET=<openssl rand -hex 32>

COMPOSE_PROFILES=cloudflared
CLOUDFLARE_TUNNEL_TOKEN=<token from Cloudflare Zero Trust -> Tunnels>
CABRICODE_TRUST_PROXY=true
CABRICODE_ALLOW_PUBLIC_SIGNUP=false
```

In Cloudflare Zero Trust → **Networks → Tunnels**, add routes in this exact order:

| Hostname            | Path                                                                  | Service             |
| :------------------ | :-------------------------------------------------------------------- | :------------------ |
| `cloud.example.com` | `^/(api\|v1\|v2\|cabricode/issue)/\|^/\.well-known/oauth-\|^/health$` | `http://cloud:8080` |
| `cloud.example.com` | _(empty)_                                                             | `http://web:8080`   |
| `admin.example.com` | `^/(api/auth\|v1)/`                                                   | `http://cloud:8080` |
| `admin.example.com` | _(empty)_                                                             | `http://admin:8080` |
| `*.example.com`     | _(empty)_                                                             | `http://cloud:8080` |

Verify DNS has proxied CNAMEs for `cloud`, `admin`, and `*` pointing to `<tunnel-id>.cfargotunnel.com`,
turn on **Always Use HTTPS**, then start the stack:

```bash
docker compose up -d --build
```

1. Open `https://cloud.example.com/setup` and create your superadmin + organization.
2. Enable **2FA** immediately under account **Security** (required hygiene for a public hostname).
3. Add a daily Postgres backup cron (`crontab -e`):

```cron
0 4 * * * cd ~/CabriCode/deploy && docker compose exec -T postgres pg_dump -U cabricode -Fc cabricode > ~/backups/cabricode-$(date +\%F).dump
```

Back up `deploy/.env` securely alongside the dumps (never commit it).

---

## Step 2 — Primary Agent Box (ROG Ally / Dedicated Linux)

Run the idempotent host setup script (requires `sudo` for sysctl/logind/zram):

```bash
sudo T3CODE_RELAY_URL=https://cloud.example.com \
  CABRICODE_ACCEPT_ISSUE_DISPATCH=true \
  bash deploy/homelab/ally-agent-setup.sh
```

Then, as your regular user:

```bash
export T3CODE_RELAY_URL=https://cloud.example.com
cabricode connect
cabricode harness init
# Edit ~/.cabricode/harness/AGENTS.md and ~/.cabricode/harness/mcp.json
cabricode harness sync
```

`cabricode` automatically keeps your installed harnesses (Claude Code, Codex, Antigravity,
OpenCode, Cursor, Copilot, Kiro, fx) synced every minute while running—and you can run
`cabricode harness link-project` inside any repo to symlink `./.cabricode/AGENTS.md`, skills,
and `.mcp.json` while keeping `git status` clean via `.git/info/exclude`.

---

## Step 3 — Disposable T3OS Sandboxes + Local CI on Proxmox (i5-7500)

1. Install **Proxmox VE** on the desktop.
2. Build a custom `t3os` ISO on your Linux machine (see `pingdotgg/t3os`), upload it to Proxmox ISO
   storage, and create a VM (4 vCPU, 8–12 GB RAM, 64–128 GB disk, virtio NIC).
3. Enable the Proxmox firewall on the VM's NIC and copy `deploy/homelab/proxmox-sandbox-firewall.fw`
   to `/etc/pve/firewall/<VMID>.fw` (edit your admin IP first). This blocks passwordless-root agents
   from reaching your home LAN or Control Plane Postgres.
4. Boot T3OS, SSH in, and run:

```bash
T3CODE_RELAY_URL=https://cloud.example.com \
  bash t3os-postinstall-cabricode.sh
```

5. Take a clean Proxmox snapshot (`qm snapshot <VMID> clean-base`). Anytime an agent trashes the
   box, roll back in seconds (`qm rollback <VMID> clean-base`).

### Docker sandboxes for your team

To share a machine's hardware without its files and logins, run the
[Docker sandbox provisioner](sandbox-provisioner/README.md) on it. Members launch their own container
from CabriCode, each with a private home that keeps their logins.

### Local GitHub CI

- **Pre-push local checks:** Install `nektos/act` + Docker on the Ally or a Proxmox VM and run
  `act pull_request` locally.
- **Self-hosted ephemeral GitHub Actions runner:** Run `actions/runner` with `--ephemeral` inside a
  dedicated firewalled Proxmox VM (or container) for **private repos** (avoid running self-hosted
  runners on untrusted public PRs).

---

## Step 4 — Phone Access & Android APK

- **Instant (PWA):** Open `https://cloud.example.com` on your phone and **Add to Home Screen**.
- **Native Android APK:** Build a standalone APK pointed at your cloud using
  `deploy/homelab/build-android-apk.sh`:

```bash
T3CODE_RELAY_URL=https://cloud.example.com \
  T3CODE_HOSTED_APP_URL=https://cloud.example.com \
  bash deploy/homelab/build-android-apk.sh
```
