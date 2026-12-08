# Joins Plana's tailnet in login shells when a key is passed in. Output is kept out of the
# caller's stdout, and the key is dropped from the shell's env.
if [ -n "${PLANA_TAILSCALE_AUTHKEY:-}" ] && command -v tailscale >/dev/null 2>&1; then
  (
    umask 077
    if ! pgrep -x tailscaled >/dev/null; then
      mkdir -p /var/lib/tailscale
      nohup tailscaled --state=/var/lib/tailscale/tailscaled.state >/var/log/tailscaled.log 2>&1 &
      sleep 3
    fi
    if ! tailscale status >/dev/null 2>&1; then
      printf '%s' "$PLANA_TAILSCALE_AUTHKEY" > /run/plana-ts.key
      timeout 45 tailscale up --auth-key=file:/run/plana-ts.key --advertise-tags=tag:sandbox \
        --hostname="plana-sandbox-$(hostname | tr -cd 'a-z0-9' | cut -c1-12)" --accept-dns=true
      : > /run/plana-ts.key
    fi
  ) >/var/log/plana-tailnet.log 2>&1 </dev/null
  unset PLANA_TAILSCALE_AUTHKEY
fi
