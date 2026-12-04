# T3 Connect troubleshooting

A T3 Connect connection passes through four stages:

1. **This device** reaches T3 Connect over the internet.
2. **T3 Connect** verifies your sign-in and host link.
3. **The host's tunnel** (`cloudflared`) forwards the request to the host.
4. **T3 Code on the host** answers.

When a connection fails, open **Settings → Environments**, select the environment, and choose **Details**—the first failed stage identifies the cause below. On the host itself, run `t3 connect status` or check **Settings → Sharing & access**.

## The host's tunnel is offline

T3 Connect could not reach the host's tunnel (host is asleep/offline, T3 Code isn't running, or outbound port 7844 is blocked).

1. Confirm the host is awake and running T3 Code.
2. Run `t3 connect status` on the host.

## Port 7844 is blocked on the host

`cloudflared` connects outbound to Cloudflare on **TCP and UDP port 7844** (normal web traffic still works when 7844 is blocked).

- **Tailscale exit node**: Run `tailscale set --exit-node=` on the host or allow outbound 7844 on the exit node.
- **Work VPN / firewall**: Allow outbound TCP/UDP 7844, or bypass T3 Connect by adding a direct Tailscale route ([Reach one machine several ways](./remote-access.md#reach-one-machine-several-ways)).

## The tunnel works, but T3 Code does not answer

The tunnel is up, but T3 Code didn't respond on `127.0.0.1` (crashed, starting up, port changed, or `T3CODE_HOST` bound only a non-loopback IP).

Restart T3 Code on the host (`t3 service restart` for a background service) and run `t3 connect status`.

## The T3 Connect address does not resolve or answer

The host's T3 Connect address failed DNS, TLS, connection, or timed out.

1. Confirm the host is online and run `t3 connect status`.
2. If only the host fails, check DNS/VPN/proxy (stale DNS caches clear in ~30 minutes).
3. If the address no longer points to this host, re-link it: toggle **T3 Connect** off and on in **Settings → Sharing & access**, or run `t3 connect link` and restart the server.

## This device can't reach T3 Connect

The issue is on the client device's network:

1. Check for captive portals or dead Wi-Fi.
2. Temporarily disable VPNs, firewalls, ad blockers, or DNS filters (on iPhone, test turning off Wi-Fi **Connectivity Assist**).
3. Try another network or add a direct Tailscale route ([Reach one machine several ways](./remote-access.md#reach-one-machine-several-ways)).

## Sign-in, account, or link problems

- **Different account**: A machine links to one T3 Connect account. Sign in to the same account on both sides. To move the host to your account, choose **Unlink** in its T3 Connect setting, or run `t3 connect logout && t3 connect` on it.
- **T3 Connect disabled on host**: Turn on **Settings → Sharing & access → T3 Connect** or run `t3 connect`.
- **Link not yet applied**: Restart T3 Code on the host (`t3 service restart` or restart desktop app).
- **Expired session**: Sign out of T3 Connect and sign back in.
- **Waiting for device approval**: Approve the displayed code from an existing device or run `t3 auth connect-device approve <code>` on the host ([Approve new devices](./remote-access.md#approve-new-devices)).
- **Machine limit reached**: Turn remote access off on, or deregister, an unused host, or [link a paid T3 Chat account](./remote-access.md#more-machines-with-t3-chat), then restart the host.

## The clock is off

T3 Connect uses short-lived signed proofs. Enable automatic date and time on both the host and client device, then retry.

## The host runs an older T3 Code

Update T3 Code on the host machine ([Updating T3 Code](./updating.md)).

## T3 Connect returned an error

| Error                                                          | Fix                                                                                                                           |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Remote access needs a linked T3 Connect account                | Turn on **T3 Connect** in the host's **Settings → Sharing & access** while signed in, or run `t3 connect`.                    |
| Remote access needs the server to listen on a loopback address | Start the server without `--host`, or with `--host 127.0.0.1`, `::1`, `localhost`, or `0.0.0.0`.                              |
| This account already has its maximum of T3 Connect tunnels     | Turn remote access off on, or unlink, a host you don't need, or link a paid T3 Chat account; then turn it on again.           |
| This machine is linked to a different T3 Connect account       | Unlink it from that account, or choose **Unlink** in the host's T3 Connect setting, then link it again.                       |
| This machine already has its maximum of links                  | Unlink it from devices you no longer use, then link it again.                                                                 |
| Could not reach Live agents                                    | Check the host's network connection, then run `t3 connect` again.                                                             |
| The link code is invalid or expired                            | Run `t3 connect` again. A code works once, for ten minutes.                                                                   |
| The machine is offline                                         | Start the host's server, or check `t3 service status`. It reads online once its tunnel connector is up.                       |
| The machine did not answer the connect request                 | Restart the host's server, then try again.                                                                                    |
| Sign in to T3 Connect again to connect                         | Sign in again on this device.                                                                                                 |
| Too many connect requests                                      | Wait a moment, then try again.                                                                                                |
| HTTP 403 (unrecognized)                                        | If device approval is on, update the client and approve it; otherwise check proxies/firewalls and save any Cloudflare Ray ID. |
| HTTP 408, 429, or 5xx                                          | Temporary—wait a few minutes for automatic retry.                                                                             |

After fixing a permanent error, restart the host (`t3 service restart` or restart `t3 serve`). If T3 Code stops when SSH disconnects, see [background-service troubleshooting](./background-service.md#troubleshooting).

## Report a problem

Open an issue on [GitHub](https://github.com/pingdotgg/t3code/issues) with:

- **Copy diagnostics** from the environment's **Details**
- Output of `t3 connect status` on the host
- Trace ID (if shown)
- `~/.t3/userdata/logs/relay-client.ndjson` (tunnel tokens are already stripped)
