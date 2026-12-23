#!/bin/bash
# Turns a fresh VM into the box image: T3's runtime, the agents, the add-on, one service. No accounts, no secrets.
set -euo pipefail
HUB=$1 VERSION=$2; export HOME=/home/user; cd ~; . ~/.nvm/nvm.sh >/dev/null 2>&1 || true; NODE=$(command -v node)
sudo install -d -o user /opt/t3cloud /opt/t3cloud/agent /opt/t3cloud/agent/dev-replay /etc/codex /etc/claude-code
npm i -g "t3@$VERSION" >/dev/null; cd /opt/t3cloud
# Google's own program, as Google ships it, and Tailscale. Neither is signed in or joined here.
(curl -fsSL https://antigravity.google/cli/install.sh | bash >/tmp/agy.log 2>&1 && sudo install -m 755 ~/.local/bin/agy /usr/local/bin/agy && rm -rf ~/.local/bin/agy ~/.gemini ~/.antigravity) & (curl -fsSL https://tailscale.com/install.sh | sudo sh >/tmp/tailscale.log 2>&1 && sudo systemctl disable --now tailscaled && sudo rm -rf /var/lib/tailscale) & EXTRAS="$!"
for f in manifest.json box.mjs slot.mjs dial.mjs work.mjs rules.mjs brief.mjs link.mjs changes.mjs ssh.mjs hook sh bashenv git-remote-https agent/dev-replay-agent.ts agent/dev-replay/showcase_transcript.ndjson; do curl -fsSL "$HUB/cloud/$f" -o "$f" & done
(T3CODE_NO_BROWSER=1 t3 serve --base-dir /tmp/first --host 127.0.0.1 --port 4999 --no-browser >/tmp/first.log 2>&1 & echo $! >/tmp/first.pid) # the first run downloads T3's runtime
for i in $(seq 600); do curl -sf -m1 http://127.0.0.1:4999/.well-known/t3/environment >/dev/null && break; sleep 0.1; done
P=$(cat /tmp/first.pid); kill "$P" || true; for i in $(seq 100); do kill -0 "$P" 2>/dev/null || break; sleep 0.1; done; wait; rm -rf /tmp/first || true; mv ~/.t3/runtime/versions /opt/t3cloud/runtime; chmod +x hook sh git-remote-https
# Every step of either agent goes through the hook. These files are machine policy: a project or an agent cannot switch them off.
python3 - <<'P'
import json
def h(agent, pre): return [{"hooks": [{"type": "command", "command": f"/opt/t3cloud/hook {agent}{' pre' if pre else ''}", "timeout": 60, **({"onFailure": "block"} if pre and agent == "claude" else {})}]}]
ev = {"UserPromptSubmit": False, "PreToolUse": True, "PostToolUse": False}
json.dump({"hooks": {k: h("claude", v) for k, v in {**ev, "PostToolUseFailure": False}.items()}}, open("/etc/claude-code/managed-settings.json", "w"), indent=1)
json.dump({"hooks": {k: [{"hooks": [{**x, **({"additionalContextLimit": 5000} if k == "UserPromptSubmit" else {})} for x in h("codex", v)[0]["hooks"]]}] for k, v in ev.items()}}, open("/etc/codex/hooks.json", "w"), indent=1)
P
sudo chown -R root:root /etc/claude-code /etc/codex
sudo tee /etc/systemd/system/t3box.service >/dev/null <<U
[Unit]
Description=T3 Cloud box
StartLimitIntervalSec=0
[Service]
User=user
WorkingDirectory=/home/user
ExecStart=$NODE /opt/t3cloud/box.mjs
Environment=PATH=$(dirname "$NODE"):/usr/local/bin:/usr/bin:/bin
Restart=always
RestartSec=50ms
[Install]
WantedBy=multi-user.target
U
sudo systemctl daemon-reload; sudo systemctl enable --now t3box
