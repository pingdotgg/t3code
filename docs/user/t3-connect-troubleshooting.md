# T3 Connect troubleshooting

A T3 Connect connection passes through four stages:

1. **This device** reaches T3 Connect over the internet.
<<<<<<< HEAD
2. **T3 Connect** checks your sign-in and the host's link.
3. **The host's tunnel** (cloudflared on the host) carries the request to the host.
4. **RuCode on the host** answers.
=======
2. **T3 Connect** verifies your sign-in and host link.
3. **The host's tunnel** (`cloudflared`) forwards the request to the host.
4. **RuCode on the host** answers.
>>>>>>> 163c174803

When a connection fails, open **Settings → Environments**, select the environment, and choose **Details**—the first failed stage identifies the cause below. On the host itself, run `t3 connect status` or check **Settings → Sharing & access**.

## The host's tunnel is offline

T3 Connect could not reach the host's tunnel (host is asleep/offline, RuCode isn't running, or outbound port 7844 is blocked).

<<<<<<< HEAD
- The host is asleep, turned off, or offline.
- RuCode is not running on the host.
- The host's network blocks the tunnel. See
  [Port 7844 is blocked on the host](#port-7844-is-blocked-on-the-host).

Fix:

1. Make sure the host is awake and RuCode runs on it.
2. On the host, run `t3 connect status`. It names the problem on the host's side.
3. If the host was offline for a long time, T3 Connect removes its tunnel. Start
   RuCode on the host and update it to the latest version. It gets a new tunnel.
=======
1. Confirm the host is awake and running RuCode.
2. Run `t3 connect status` on the host.
3. If the host was offline for 7+ days on an older version, start and update RuCode on the host to recreate its tunnel.
>>>>>>> 163c174803

## Port 7844 is blocked on the host

`cloudflared` connects outbound to Cloudflare on **TCP and UDP port 7844** (normal web traffic still works when 7844 is blocked).

- **Tailscale exit node**: Run `tailscale set --exit-node=` on the host or allow outbound 7844 on the exit node.
- **Work VPN / firewall**: Allow outbound TCP/UDP 7844, or bypass T3 Connect by adding a direct Tailscale route ([Reach one machine several ways](./remote-access.md#reach-one-machine-several-ways)).

## The tunnel works, but RuCode does not answer

<<<<<<< HEAD
The host's tunnel is up, but it cannot reach RuCode on the host. Common causes:

- RuCode on the host stopped, crashed, or is still starting.
- RuCode restarted on a different port, for example after an update, and the
  tunnel still points at the old port.
- The server binds only one network address with `T3CODE_HOST`. The tunnel
  sends requests to `127.0.0.1`, so the server must also listen there.

Fix: restart RuCode on the host. For the background service, run
`t3 service restart`. Then run `t3 connect status` on the host.
=======
The tunnel is up, but RuCode didn't respond on `127.0.0.1` (crashed, starting up, port changed, or `T3CODE_HOST` bound only a non-loopback IP).

Restart RuCode on the host (`t3 service restart` for a background service) and run `t3 connect status`.
>>>>>>> 163c174803

## The T3 Connect address does not resolve or answer

The host's T3 Connect address failed DNS, TLS, connection, or timed out.

<<<<<<< HEAD
Fix:

1. Make sure the host is awake and online.
2. On the host, run `t3 connect status`.
3. If the check fails only on the host, check the host's DNS, VPN, or proxy.
   If it says the host's network has an old cached answer, wait: it usually
   clears within about 30 minutes.
4. If it says the address no longer points to this machine's tunnel, the
   environment was likely removed from T3 Connect. Link it again: on a desktop
   host, turn **T3 Connect** off and on in **Settings > Sharing & access**. On a
   command-line host, run `t3 connect link`, then restart RuCode.
=======
1. Confirm the host is online and run `t3 connect status`.
2. If only the host fails, check DNS/VPN/proxy (stale DNS caches clear in ~30 minutes).
3. If the address no longer points to this host, re-link it: toggle **T3 Connect** off and on in **Settings → Sharing & access**, or run `t3 connect link` and restart the server.
>>>>>>> 163c174803

## This device can't reach T3 Connect

The issue is on the client device's network:

1. Check for captive portals or dead Wi-Fi.
2. Temporarily disable VPNs, firewalls, ad blockers, or DNS filters (on iPhone, test turning off Wi-Fi **Connectivity Assist**).
3. Try another network or add a direct Tailscale route ([Reach one machine several ways](./remote-access.md#reach-one-machine-several-ways)).

## Sign-in, account, or link problems

<<<<<<< HEAD
This device's T3 Connect sign-in is not ready yet, or T3 Connect does not have
an active link between your account and the host.

- **The host is linked to a different account.** Sign in to the same T3 Connect
  account on this device and on the host. On the host, run `t3 connect logout`,
  then `t3 connect`.
- **T3 Connect is off on the host, or the host only publishes agent activity.**
  On the host, open **Settings > Sharing & access** and turn **T3 Connect** on, or
  run `t3 connect`.
- **The host was linked, but the server did not apply the link yet.** Restart
  the server on the host: quit and reopen the RuCode desktop app, run
  `t3 service restart`, or stop `t3 serve` and run it again.
- **This device's sign-in expired, or the host no longer accepts this
  device.** Sign out of T3 Connect and sign in again.
- **This device is still loading its T3 Connect sign-in.** Wait a moment;
  RuCode retries on its own. If it keeps waiting, reload or restart RuCode on
  this device.
- **The host is waiting for you to approve this device.** The host requires
  approval for new devices. Approve the code this device shows from a device
  that is already connected, or run `t3 auth connect-device approve <code>` on
  the host. See [Approve new devices](./remote-access.md#approve-new-devices).
- **Your account reached its tunnel limit.** Remove an environment you do not
  use from your T3 account's T3 Connect page, or
  [link a paid T3 Chat account](./remote-access.md#more-machines-with-t3-chat)
  for a higher limit. Then restart RuCode on the host.
=======
- **Different account**: Sign in to the same T3 Connect account on both sides (on host: `t3 connect logout && t3 connect`).
- **T3 Connect disabled on host**: Turn on **Settings → Sharing & access → T3 Connect** or run `t3 connect`.
- **Link not yet applied**: Restart RuCode on the host (`t3 service restart` or restart desktop app).
- **Expired session**: Sign out of T3 Connect and sign back in.
- **Waiting for device approval**: Approve the displayed code from an existing device or run `t3 auth connect-device approve <code>` on the host ([Approve new devices](./remote-access.md#approve-new-devices)).
- **Machine limit reached**: Deregister an unused host or [link a paid T3 Chat account](./remote-access.md#more-machines-with-t3-chat), then restart the host.
>>>>>>> 163c174803

## The clock is off

T3 Connect uses short-lived signed proofs. Enable automatic date and time on both the host and client device, then retry.

## The host runs an older RuCode

<<<<<<< HEAD
This app needs a newer RuCode on the host. Update RuCode on the host. See
[Updating RuCode](./updating.md).

## T3 Connect returned an error

| Error                                                     | Fix                                                                                                                                                                                                 |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `environment_link_limit_exceeded` or managed tunnel limit | Remove an unused environment or link a paid T3 Chat account, then restart RuCode on the host.                                                                                                       |
| `auth_invalid` or `invalid_bearer`                        | Run `t3 connect login`. If credentials were revoked, run `t3 connect logout`, then `t3 connect` again. Restart the server after signing in.                                                         |
| Expired or invalid link proof                             | Check the host's date and time, update RuCode, then restart it.                                                                                                                                     |
| HTTP 403 without a recognized error                       | If the host requires approval for new devices, update RuCode on this device and approve it. Otherwise check relay access, proxies, and firewall rules. Keep any Cloudflare Ray ID for a bug report. |
| HTTP 408, 429, or 5xx                                     | Wait a few minutes. RuCode retries temporary failures on its own.                                                                                                                                   |

After you fix a permanent rejection, restart the host's server with
`t3 service restart`. For a foreground server, stop it and run `t3 serve` again.

If RuCode on the host disappears when SSH closes, see
[background-service troubleshooting](./background-service.md#troubleshooting).
=======
Update RuCode on the host machine ([Updating RuCode](./updating.md)).

## T3 Connect returned an error

| Error                                            | Fix                                                                                                                           |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `environment_link_limit_exceeded` / tunnel limit | Deregister an unused host or link a paid T3 Chat account, then restart the host.                                              |
| `auth_invalid` / `invalid_bearer`                | Run `t3 connect login` (or `t3 connect logout && t3 connect`), then restart the server.                                       |
| Expired or invalid link proof                    | Sync system clock, update RuCode, and restart.                                                                               |
| HTTP 403 (unrecognized)                          | If device approval is on, update the client and approve it; otherwise check proxies/firewalls and save any Cloudflare Ray ID. |
| HTTP 408, 429, or 5xx                            | Temporary—wait a few minutes for automatic retry.                                                                             |

After fixing a permanent error, restart the host (`t3 service restart` or restart `t3 serve`). If RuCode stops when SSH disconnects, see [background-service troubleshooting](./background-service.md#troubleshooting).
>>>>>>> 163c174803

## Report a problem

Open an issue on [GitHub](https://github.com/pingdotgg/t3code/issues) with:

- **Copy diagnostics** from the environment's **Details**
- Output of `t3 connect status` on the host
- Trace ID (if shown)
- `~/.t3/userdata/logs/relay-client.ndjson` (tunnel tokens are already stripped)
