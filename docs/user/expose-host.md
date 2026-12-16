# Expose this host

Pair a phone, a browser, or a webhook sender with a T3 Code host that is not on your current network. Pick one setup below. Each one says which T3 Code setting or command goes with it.

This build does not include T3 Connect, so you bring the network path yourself. T3 Code gives you two pieces:

- **Public access**: one host setting for the public base URL. Pairing links and webhook URLs use it. Set it in **Settings → Sharing & access → Public access**, with `t3 environment public-url https://t3.example.com`, or in `settings.json`:

  ```json
  { "publicAccess": { "url": "https://t3.example.com" } }
  ```

- **Tunnel helpers**: T3 Code can start a tunnel CLI you already installed and use the URL it reports. Pick one in **Settings → Sharing & access → Public access**, or run `t3 environment tunnel <tailscale-funnel|zrok|ngrok|cloudflared>`. `--name` sets a reserved zrok name or an ngrok static domain, and `--port` sets the Tailscale Funnel port. Each flag is refused for the other providers. In `settings.json`:

  ```json
  { "publicAccess": { "tunnel": { "provider": "zrok", "name": "mything" } } }
  ```

  Helpers never install a CLI or sign in for you. Install it and sign in once (steps below), then turn the helper on. Check the result with `t3 status`, which shows the public URL and the tunnel state.

To turn public access off, run `t3 environment public-url --clear` or pick **Off** in Settings. `t3 environment tunnel off` removes only the tunnel and keeps a custom URL if you set one.

In the examples, `<port>` is the port your T3 Code server listens on: 3773 by default, or the `--port` you started it with.

## Local network (LAN)

For devices on the same Wi-Fi or wired network.

1. Turn on network access. On desktop, enable **Settings → Sharing & access → Network access** (the app restarts). On a CLI host, run `t3 up --lan` (background service) or `t3 serve --lan`.
2. Run `t3 pair --local`, or create a pairing link in **Settings → Sharing & access**, and open it on the other device.

`t3 pair --local` always gives the direct LAN or loopback address, even when a public URL is set. Plain `http://` works on a LAN, but the hosted web app and OAuth sign-ins for [outside agents](./outside-agents.md) need HTTPS.

## Tailscale

Join both devices to the same tailnet, then pair over the host's Tailscale address.

```sh
tailscale up
t3 serve --lan
t3 pair --tailscale
```

`t3 pair --tailscale` wins over a public URL, so it works whatever else you configured.

### Tailscale HTTPS

For an `https://` address inside your tailnet, enable [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates), then:

```sh
t3 serve --tailscale-serve
```

On desktop, turn on **Settings → Sharing & access → Tailscale HTTPS**. Serve uses port 443. Pass `--tailscale-serve-port` if 443 is taken. Only devices on your tailnet can reach this address.

### Tailscale Funnel

Funnel makes the host reachable from the whole internet, not only your tailnet. It needs `tailscale up` and Funnel allowed for your tailnet.

```sh
tailscale funnel --bg --https=8443 http://127.0.0.1:<port>
```

Or let T3 Code run it:

```sh
t3 environment tunnel tailscale-funnel --port 8443
```

The helper uses port 8443 by default, or 10000 with `--port 10000`. It does not use 443, so Funnel can run next to Tailscale HTTPS (which serves on 443). Funnel gives you a stable `https://<machine>.<tailnet>.ts.net:8443` address, which works for webhooks.

Funnel keeps running in the background on its own. When the server stops, it turns off the Funnel it opened; after a crash, the next start turns it off. It never removes your Tailscale Serve routes. To turn a Funnel off by hand:

```sh
tailscale funnel --https=8443 off
```

## zrok

Sign in once with `zrok enable <token>` (`zrok2 enable <token>` when zrok 2 is installed as `zrok2`). zrok 2 (installed as `zrok`, or as `zrok2` by some installers) changed how reserved shares work, so each command below is given for both versions. The helper runs `zrok2` if it is installed, otherwise `zrok`, and supports zrok 2 only for a reserved name.

**Ephemeral share**: a new address on each start.

```sh
zrok share public http://127.0.0.1:<port> --headless    # zrok 1 and 2 (`zrok2` on some installs)
```

**Reserved name**: a stable address. Recommended for webhooks.

```sh
# zrok 1
zrok reserve public http://127.0.0.1:<port> --unique-name mything
zrok share reserved mything --headless

# zrok 2: create the name once, then share with it
zrok create name mything
zrok share public http://127.0.0.1:<port> --name-selection public:mything --headless
```

With the helper:

```sh
t3 environment tunnel zrok                  # ephemeral
t3 environment tunnel zrok --name mything   # reserved (create the name first, zrok 2 only)
```

With zrok 2, `--name mything` uses the `public` namespace. Pass `--name <namespace>:<name>` for a name in another namespace.

A free zrok share shows a "You are about to visit a zrok share" page the first time a browser opens it. Click **Visit Share** once. Webhooks and other non-browser requests are not affected.

## ngrok

Sign in once with `ngrok config add-authtoken <token>`. A free account gets one static domain in the ngrok dashboard.

```sh
ngrok http <port> --url <static-domain>
```

With the helper:

```sh
t3 environment tunnel ngrok --name <static-domain>
```

Without a static domain the address changes on every start.

## cloudflared

**Quick tunnel**:

```sh
cloudflared tunnel --no-autoupdate --url http://127.0.0.1:<port>
```

```sh
t3 environment tunnel cloudflared
```

The quick tunnel's `https://….trycloudflare.com` address changes every time it starts. It is fine for pairing a phone once, but not for webhooks: the address you registered is gone after a restart.

**Named tunnel**: Create and run it with `cloudflared` as usual, then enter its hostname as a **Custom URL** (`t3 environment public-url https://t3.example.com`). T3 Code does not manage named tunnels.

## localtunnel

Manual only. T3 Code has no helper for it. Start it yourself and enter the address as a **Custom URL**.

```sh
npx localtunnel --port <port>
```

It is often unreliable. Browsers show a password page before the site loads, and phones and webhook senders can be blocked by it. Prefer one of the options above.

## Router port forwarding

Forward an external port on your router to the host's port, then use your public address or a dynamic DNS name.

- Put a reverse proxy (Caddy, nginx, Traefik) in front of T3 Code to terminate TLS, and set the Custom URL to its `https://` address.
- `http://` is allowed. Pairing codes, session tokens, and your conversations then travel unencrypted across the internet. Use it only for short tests.
- Your router must allow connections from outside, and your ISP must not use carrier-grade NAT. If either is a problem, use a tunnel instead.

## Webhooks from Linear, GitHub and others

Scheduled tasks with **On webhook** get a URL of the form `https://<public-url>/api/hooks/<taskId>/<token>`. Set the public URL first, then copy the task's webhook URL.

Use an address that does not change, because the sender stores the URL you register:

- a reserved zrok name
- an ngrok static domain
- Tailscale Funnel
- your own domain, through a named cloudflared tunnel or a reverse proxy

Ephemeral tunnel URLs (zrok ephemeral, cloudflared quick tunnels, ngrok without a static domain) break every registered webhook on restart. After changing the address, register the new URL with each sender.

## Security

- A public URL exposes the login and pairing endpoints to the internet. Pairing codes and sessions are still required to use anything.
- Treat pairing links and codes as passwords. Don't paste them into chats, logs, or screenshots.
- The webhook's secret token is part of its path. Where the sender supports it, turn on **Require signature** (HMAC) on the task so a leaked URL alone is not enough. **Rotate** replaces the token.
- Each webhook task accepts at most 60 requests a minute and holds at most 20 deliveries that are waiting or running. Requests over either limit get `HTTP 429`.
- Revoke devices and sessions you no longer use in **Settings → Sharing & access** (or `t3 auth session revoke <id>`).
- Prefer HTTPS. Every option above except plain port forwarding gives you it.
- To stop exposing the host, run `t3 environment public-url --clear` (or pick **Off** in Settings). A [managed policy](./managed-policy.md#clients-and-public-access) can forbid public access with `"connect": false`.

## Troubleshooting

- **The helper says the CLI is missing or not signed in.** T3 Code runs the CLI installed on the host. Install it and sign in as described above, then run `t3 status`.
- **The address does not answer.** Open it in a browser on another network. Confirm the tunnel process is running and that it points at the port your T3 Code server listens on.
- **Paired devices stopped connecting after a restart.** The tunnel address probably changed. Use a stable address or re-pair.
- **Webhooks stopped arriving.** Compare the address registered with the sender to the one on the task. Check **Deliveries** from the task's menu.
