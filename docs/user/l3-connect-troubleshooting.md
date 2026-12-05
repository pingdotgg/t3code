# L3 Connect troubleshooting

A L3 Connect connection passes through four stages:

1. **This device** reaches L3 Connect over the internet.
2. **L3 Connect** verifies your sign-in and host link.
3. **The host's tunnel** (`cloudflared`) forwards the request to the host.
4. **L3 Code on the host** answers.

When a connection fails, open **Settings → Environments**, select the environment, and choose **Details**—the first failed stage identifies the cause below. On the host itself, run `l3 connect status` or check **Settings → Sharing & access**.

## The host's tunnel is offline

L3 Connect could not reach the host's tunnel (host is asleep/offline, L3 Code isn't running, or outbound port 7844 is blocked).

1. Confirm the host is awake and running L3 Code.
2. Run `l3 connect status` on the host.
3. If the host was offline for 7+ days on an older version, start and update L3 Code on the host to recreate its tunnel.

## Port 7844 is blocked on the host

`cloudflared` connects outbound to Cloudflare on **TCP and UDP port 7844** (normal web traffic still works when 7844 is blocked).

- **Tailscale exit node**: Run `tailscale set --exit-node=` on the host or allow outbound 7844 on the exit node.
- **Work VPN / firewall**: Allow outbound TCP/UDP 7844, or bypass L3 Connect by adding a direct Tailscale route ([Reach one machine several ways](./remote-access.md#reach-one-machine-several-ways)).

## The tunnel works, but L3 Code does not answer

The tunnel is up, but L3 Code didn't respond on `127.0.0.1` (crashed, starting up, port changed, or `L3CODE_HOST` bound only a non-loopback IP).

Restart L3 Code on the host (`l3 service restart` for a background service) and run `l3 connect status`.

## The L3 Connect address does not resolve or answer

The host's L3 Connect address failed DNS, TLS, connection, or timed out.

1. Confirm the host is online and run `l3 connect status`.
2. If only the host fails, check DNS/VPN/proxy (stale DNS caches clear in ~30 minutes).
3. If the address no longer points to this host, re-link it: toggle **L3 Connect** off and on in **Settings → Sharing & access**, or run `l3 connect link` and restart the server.

## This device can't reach L3 Connect

The issue is on the client device's network:

1. Check for captive portals or dead Wi-Fi.
2. Temporarily disable VPNs, firewalls, ad blockers, or DNS filters (on iPhone, test turning off Wi-Fi **Connectivity Assist**).
3. Try another network or add a direct Tailscale route ([Reach one machine several ways](./remote-access.md#reach-one-machine-several-ways)).

## Sign-in, account, or link problems

- **Different account**: Sign in to the same L3 Connect account on both sides (on host: `l3 connect logout && l3 connect`).
- **L3 Connect disabled on host**: Turn on **Settings → Sharing & access → L3 Connect** or run `l3 connect`.
- **Link not yet applied**: Restart L3 Code on the host (`l3 service restart` or restart desktop app).
- **Expired session**: Sign out of L3 Connect and sign back in.
- **Waiting for device approval**: Approve the displayed code from an existing device or run `l3 auth connect-device approve <code>` on the host ([Approve new devices](./remote-access.md#approve-new-devices)).
- **Machine limit reached**: Deregister an unused host or [link a paid T3 Chat account](./remote-access.md#more-machines-with-t3-chat), then restart the host.

## The clock is off

L3 Connect uses short-lived signed proofs. Enable automatic date and time on both the host and client device, then retry.

## The host runs an older L3 Code

Update L3 Code on the host machine ([Updating L3 Code](./updating.md)).

## L3 Connect returned an error

| Error                                            | Fix                                                                                                                           |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `environment_link_limit_exceeded` / tunnel limit | Deregister an unused host or link a paid T3 Chat account, then restart the host.                                              |
| `auth_invalid` / `invalid_bearer`                | Run `l3 connect login` (or `l3 connect logout && l3 connect`), then restart the server.                                       |
| Expired or invalid link proof                    | Sync system clock, update L3 Code, and restart.                                                                               |
| HTTP 403 (unrecognized)                          | If device approval is on, update the client and approve it; otherwise check proxies/firewalls and save any Cloudflare Ray ID. |
| HTTP 408, 429, or 5xx                            | Temporary—wait a few minutes for automatic retry.                                                                             |

After fixing a permanent error, restart the host (`l3 service restart` or restart `l3 serve`). If L3 Code stops when SSH disconnects, see [background-service troubleshooting](./background-service.md#troubleshooting).

## Report a problem

Open an issue on [GitHub](https://github.com/luinbytes/l3code/issues) with:

- **Copy diagnostics** from the environment's **Details**
- Output of `l3 connect status` on the host
- Trace ID (if shown)
- `~/.l3/userdata/logs/relay-client.ndjson` (tunnel tokens are already stripped)
