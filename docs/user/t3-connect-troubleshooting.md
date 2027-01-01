# T3 Connect troubleshooting

CabriCode Cloud is the server that you or your organization [hosts](./self-hosting.md). Some headings here still use its old name, T3 Connect, because the apps link to them.

A connection passes through four stages:

1. **This device** reaches your CabriCode Cloud.
2. **CabriCode Cloud** verifies your sign-in and host link.
3. **The host's tunnel** (a connection the host keeps open to the cloud) forwards the request to the host.
4. **CabriCode on the host** answers.

When a connection fails, open **Settings → Environments**, select the environment, and choose **Details** (**What went wrong** on mobile)—the first failed stage identifies the cause below. On the host itself, run `cabricode connect status` or check **Settings → Sharing & access**.

## The host's tunnel is offline

CabriCode Cloud could not reach the host's tunnel (host is asleep/offline, CabriCode isn't running, or the host can't reach the cloud).

1. Confirm the host is awake and running CabriCode.
2. Run `cabricode connect status` on the host.
3. On the host, open your cloud's address in a browser. If that fails, fix the host's network first.
4. Ask an administrator of the cloud whether your organization is suspended. The host keeps trying, and reconnects within about a minute after the suspension ends.

## Port 7844 is blocked on the host

CabriCode doesn't use port 7844. The host opens one WebSocket to your cloud's own address on **TCP port 443**, and needs no other port.

- **Work VPN, firewall, or proxy on the host's network**: Allow WebSocket connections to your cloud's address, or add a direct Tailscale route ([Reach one machine several ways](./remote-access.md#reach-one-machine-several-ways)).
- **Your own reverse proxy in front of the cloud**: It must pass WebSocket upgrades ([Use your own reverse proxy](./self-hosting.md#use-your-own-reverse-proxy)).

## The tunnel works, but T3 Code does not answer

The tunnel is up, but CabriCode didn't respond on `127.0.0.1` (crashed, starting up, port changed, or `T3CODE_HOST` bound only a non-loopback IP).

Restart CabriCode on the host (`cabricode service restart` for a background service) and run `cabricode connect status`.

## T3 Code on the host returned an error

The host answered but couldn't complete the request. A full disk on the host is one cause.

1. Check that the host has free disk space.
2. Restart CabriCode on the host (`cabricode service restart` for a background service).
3. If it keeps failing, copy the diagnostics from **Details** and look for the trace ID in CabriCode's log on the host.

## The T3 Connect address does not resolve or answer

The host's CabriCode Cloud address failed DNS, TLS, connection, or timed out.

1. Confirm the host is online and run `cabricode connect status`.
2. If only the host fails, check DNS/VPN/proxy (stale DNS caches clear in ~30 minutes).
3. If every host fails, check the wildcard DNS record and certificate of the tunnel domain ([DNS records](./self-hosting.md#1-create-the-dns-records)).
4. If the address no longer points to this host, re-link it: toggle **CabriCode Cloud** off and on in **Settings → Sharing & access**, or run `cabricode connect link` and restart the server.

## This device can't reach T3 Connect

If the app says **CabriCode Cloud did not answer in time**, your cloud itself may be slow. Wait a few minutes while CabriCode retries.

If it keeps failing, or the app says **This device can't reach CabriCode Cloud**, check the client device's network:

1. Check for captive portals or dead Wi-Fi.
2. Check VPN, firewall and DNS filtering.
3. Try another network or add a direct Tailscale route ([Reach one machine several ways](./remote-access.md#reach-one-machine-several-ways)).

## Sign-in, account, or link problems

- **Different account**: Sign in to the same CabriCode Cloud account on both sides (on host: `cabricode connect logout && cabricode connect`).
- **CabriCode Cloud disabled on host**: Turn on **Settings → Sharing & access → CabriCode Cloud** or run `cabricode connect`.
- **Link not yet applied**: Restart CabriCode on the host (`cabricode service restart` or restart desktop app).
- **Expired session**: Sign out of CabriCode Cloud and sign back in.
- **Waiting for device approval**: Approve the displayed code from an existing device or run `cabricode auth connect-device approve <code>` on the host ([Approve new devices](./remote-access.md#approve-new-devices)).

## The clock is off

CabriCode Cloud uses short-lived signed proofs. Enable automatic date and time on both the host and client device, then retry.

## The host runs an older T3 Code

Update CabriCode on the host machine ([Updating CabriCode](./updating.md)).

## T3 Connect returned an error

| Error                             | Fix                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `auth_invalid` / `invalid_bearer` | Run `cabricode connect login` (or `cabricode connect logout && cabricode connect`), then restart the server. |
| Expired or invalid link proof     | Sync system clock, update CabriCode, and restart.                                                            |
| HTTP 403 (unrecognized)           | If device approval is on, update the client and approve it; otherwise check proxies and firewalls.           |
| HTTP 408, 429, or 5xx             | Temporary—wait a few minutes for automatic retry.                                                            |

After fixing a permanent error, restart the host (`cabricode service restart` or restart `cabricode serve`). If CabriCode stops when SSH disconnects, see [background-service troubleshooting](./background-service.md#troubleshooting).

## Report a problem

Remove sensitive details before sharing diagnostics in an issue on [GitHub](https://github.com/ElCabrii/CabriCode/issues) with:

- **Copy diagnostics** from the environment's **Details**
- Output of `cabricode connect status` on the host
- Trace ID (if shown)
- `~/.cabricode/userdata/logs/relay-client.ndjson` (tunnel tokens are already stripped)
