# Keep SSH machines linked

While the desktop app is open, each connected SSH machine and this Mac stay linked both ways. [Continue on another machine](./remote-access.md#continue-a-thread-on-another-machine) then works between them without Tailscale or any other network setup.

## Turn it on

1. Turn on **Settings → Labs → Linked environments** on this Mac and on each SSH machine.
2. Connect the SSH machine in the desktop app ([Desktop-managed SSH](./remote-access.md#desktop-managed-ssh)).
3. In **Settings → Connections**, check that **Keep SSH machines linked** is on. It is on by default and only appears in the desktop app.

RuCode then links the two machines for you and shows the state under the switch, one line per SSH machine:

- **Linked both ways**: threads can move in either direction.
- **Linking…** or **Connecting…**: wait a moment.
- **Needs SSH key or agent sign-in**: the link can't ask for a password, so the machine must accept an SSH key or your SSH agent.
- **Turn on Linked environments in Labs on both machines**: finish step 1.
- **Off**: the setting is off.

## What to expect

Links stay listed after RuCode closes, but they only work while RuCode is open and connected to the SSH machine. After a sleep or a reconnect, RuCode restores the route on its own. If it keeps failing, the line under the switch says why.

## Trust

The return route is a local port on the SSH machine. Use this on machines whose other local users you trust, because anyone signed in to that machine can reach that port. RuCode checks on the SSH machine (with `ss` or `netstat`) that the return port listens only on loopback, and nothing reaches this Mac's server through it until that check passes. If it is open to the network, for example because the SSH server sets `GatewayPorts yes`, or RuCode can't confirm it, RuCode stops the link.

## Turn it off

Turn off **Keep SSH machines linked** to stop the route. The links stay listed. To remove one, **Forget** it under **Linked environments** in **Settings → Connections**.
