# Cove Connect troubleshooting

A connection through Cove's control panel has four stages:

1. **This device** reaches the control panel over the internet.
2. **The control panel** verifies your sign-in and the host's link.
3. **Your device** checks the host's peer ID and opens an encrypted libp2p connection, directly or through a relay.
4. **Cove Code on the host** answers.

When a connection fails, open **Settings → Environments**, select the environment, and choose **Details**—the first failed stage identifies the cause below. On the host itself, run `cove connect status` or check **Settings → Sharing & access**. That check only covers the host's side; for a problem on one device, use **Details** there.

## The host's tunnel is offline

The control panel could not reach the host's connector:

- The host is asleep, turned off, or offline.
- Cove Code is not running on the host.
- The host's network blocks the relay addresses advertised by the control panel.

1. Confirm the host is awake and running Cove Code.
2. Run `cove connect status` on the host; it names the problem on the host's side.
3. Restart Cove Code on the host and update it to the latest version. It registers again and renews its relay reservations without needing a new link.

## Relay addresses are blocked

Current Cove deployments use libp2p relays, not Cloudflare tunnels, so Cloudflare's port 7844 is not required. The host and client both need access to the relay addresses in the control panel's `/.well-known/cove-control-plane` document. Normal web traffic can work while a firewall or VPN blocks a relay's TCP or TLS WebSocket listener.

- **Tailscale exit node or VPN**: Test without it, or allow the configured relay addresses through that network.
- **Firewall or strict network**: Allow the advertised TCP and WebSocket listeners. Browser clients need a secure WebSocket relay (`/dns4/…/tcp/443/tls/ws`).
- **Multiple control-plane replicas**: Confirm every replica advertises the same peer list and reachable addresses.

If you cannot unblock the relay, connect directly instead. On the same Tailscale network, add the host's Tailscale address as a route. See [Reach one machine several ways](./remote-access.md#reach-one-machine-several-ways).

## The relay works, but Cove Code does not answer

The host is connected, but the connector cannot reach Cove Code there. Common causes:

- Cove Code on the host stopped, crashed, or is still starting.
- Cove Code restarted on a different port, for example after an update, and the connector still points at the old port.
- The server binds only one network address with `T3CODE_HOST`. The connector sends requests to `127.0.0.1`, so the server must also listen there.

Restart Cove Code on the host. For the background service, run `cove service restart`. Then run `cove connect status` on the host.

## The control-panel address does not resolve or answer

The control panel address failed DNS, TLS, connection, or timed out.

1. Confirm the host is online and run `cove connect status`.
2. If only the host fails, check the host's DNS, VPN, or proxy. Stale DNS answers usually clear within about 30 minutes.
3. Verify the control panel serves `https://<control-panel>/.well-known/cove-control-plane` with the expected OIDC issuer and relay peers. If the panel moved, sign out and enter its new address on each device.
4. If the host is no longer registered, link it again: turn **Cove Connect** off and on in **Settings → Sharing & access**, or run `cove connect link` and restart Cove Code.

## This device can't reach Cove Connect

The problem is on this device's network, not on the host:

1. Check this device's internet connection. On a captive or dead Wi-Fi network, the device can look online but cannot reach anything.
2. A VPN, firewall, ad blocker, or DNS filter on this device can block the control panel or relays. Turn it off for a moment to test.
3. On iPhone, Connectivity Assist in the Wi-Fi settings can break Cove Connect. Turn it off to test.
4. Try another network, or add a direct route to the host such as its Tailscale address. See [Reach one machine several ways](./remote-access.md#reach-one-machine-several-ways).

## Sign-in, account, or link problems

This device's sign-in is not ready yet, or the control panel does not have an active link between your account and the host.

- **Different account or panel**: Sign in to the same control panel with the same account on this device and the host. On the host, run `cove connect logout`, then `cove connect`.
- **Cove Connect is off on the host, or the host only publishes agent activity**: On the host, open **Settings → Sharing & access** and turn **Cove Connect** on, or run `cove connect`.
- **The link is not applied yet**: Restart the server on the host: quit and reopen the desktop app, run `cove service restart`, or stop `cove serve` and run it again.
- **This device's session expired, or the host no longer accepts it**: Sign out and sign in again, then approve the device if the host requires it.
- **This device is still loading its sign-in**: Wait a moment; Cove Code retries on its own. If it keeps waiting, reload or restart Cove Code on this device.
- **The host is waiting for you to approve this device**: Approve the code this device shows from a device that is already connected, or run `cove auth connect-device approve <code>` on the host. See [Approve new devices](./remote-access.md#approve-new-devices).
- **The device's peer ID does not match**: Run `cove connect peer-id` on the host and compare it with the ID shown on the device. Re-link the host if the identity changed.

A self-hosted control panel has no per-account machine limit, so a limit error usually means an outdated client or a proxy in front of the panel.

## The clock is off

Cove Connect signs requests with short-lived proofs. When the clock on this device or the host is a few minutes wrong, the control panel rejects them. Turn on automatic date and time on both devices, then retry.

## The host runs an older Cove Code

This app needs a newer Cove Code on the host. Update Cove Code on the host. See [Updating Cove Code](./updating.md).

## Cove Connect returned an error

| Error                             | Fix                                                                                                                               |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `auth_invalid` / `invalid_bearer` | Run `cove connect login` (or `cove connect logout && cove connect`), then restart the server.                                     |
| Expired or invalid link proof     | Sync the system clock, update Cove Code, and restart.                                                                             |
| HTTP 403 (unrecognized)           | If device approval is on, update the client and approve it; otherwise check proxy, firewall, and relay access. Keep the trace ID. |
| HTTP 408, 429, or 5xx             | Temporary—wait a few minutes for automatic retry.                                                                                 |
| Discovery document fetch fails    | Confirm `COVE_CP_PUBLIC_URL` and TLS on the control panel, then sign in again.                                                    |
| Relay reservation fails           | Check the host's relay addresses, firewall, and the control plane's relay peer keys; restart the host.                            |

After fixing a permanent rejection, restart the host's server with `cove service restart`. For a foreground server, stop it and run `cove serve` again.

If Cove Code on the host disappears when SSH closes, see [background-service troubleshooting](./background-service.md#troubleshooting).

## Report a problem

If none of this helps, open an issue on [GitHub](https://github.com/reonokiy/covecode/issues). Include:

- The text from **Copy diagnostics** in the environment's **Details**.
- The output of `cove connect status` on the host.
- The trace ID, if one is shown.
- If the tunnel dropped earlier, the host's connector log, `relay-client.ndjson` in the logs folder (`~/.cove/userdata/logs` by default). It records when the connection started, warned, exited, and restarted, with credentials removed.
- Never include pairing URLs, control-panel credentials, or connector tokens.
