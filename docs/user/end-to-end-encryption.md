# End-to-end encryption

When the desktop or mobile app connects to one of your machines from another network, it encrypts
everything end to end: only that machine can read it. This covers your threads, files, terminals,
images, sign-in codes, and access tokens. Anything in between, such as T3 Connect, your router,
Tailscale, or your own proxy, passes the data along but cannot read or change it.

The encryption is post-quantum: traffic someone records today should stay unreadable even to a future
quantum computer.

It works without any setup once both sides have a T3 Code version with it. The apps use it for every
machine that has an encryption key. [Older machines](#what-isnt-end-to-end-encrypted) don't have one.
[Linked environments](./remote-access.md#link-another-environment) use it too when one machine works on another.
Connections to the same machine, such as the desktop app's own environment, don't need it.

![The desktop and mobile apps encrypt end to end, so T3 Connect, routers and proxies pass the data along without reading it. A browser's connection is encrypted on each leg, and T3 Connect relays it as regular web traffic.](./images/end-to-end-encryption.svg)

## The machine's encryption key

Each machine has its own encryption key. Your devices remember the key the first time they connect.
A pairing link or QR code carries it, so a device you pair that way knows the right key from the
start. With T3 Connect device approval on, the code you compare when approving a device also checks
the key.

Without a pairing link or an approval code, your device trusts the key it is offered the first time.
To be sure of it, compare the fingerprints below, pair with a link, or turn on device approval first.

To see a machine's key in the desktop or web app, open **Settings → Sharing & access** and pick the
machine at the top. **Encryption key** shows a fingerprint such as `C5WZ 4HF8 DE7R 9TF6 6V68`. In
the mobile app, open **Settings → Sharing & access** and tap **Encryption keys**. On a machine without a screen, `t3 pair` prints it.

### "Encryption key changed"

A device stops connecting and shows this when a machine it knows offers a different key. That
happens after you reinstall T3 Code or move it to a new machine, and it would also happen if
something between your device and the machine tried to read your traffic. T3 Code can't tell those
apart, so it waits for you.

Compare the fingerprint the device shows with the one in **Settings → Sharing & access** on the
machine itself. If they match, choose **Trust new identity**. If they don't, don't trust it, and check
where the device is connecting.

### "Could not verify the encryption key"

The machine advertised the key your device knows, but the encrypted connection answered with a
different one. Nothing was sent. Something between your device and the machine is interfering, so
there is no option to trust it. Try another network, or check the proxy or relay in between.

### "Did not offer its encryption key"

Your device has used this machine's encryption key before, but now the machine offers none, so your
device doesn't connect. If you went back to an older T3 Code on the machine, update it. Otherwise
something in between may be hiding the key.

## Your device's key

The desktop and mobile apps have a key of their own too. Once an app has signed in to a machine
through an encrypted connection, that sign-in works only together with the app's key, so a copied
access token is useless on another device. This is post-quantum as well.

The app keeps its key in your system's secure storage. Older versions of the app don't have one, and
neither does the desktop app if secure storage isn't available. Those sign-ins aren't tied to a key. If
you go back to an older version, pair it again with the machines you paired directly, or update it.
Machines on T3 Connect let it in as usual, but ask you to approve the device again if device
approval is on.

## What isn't end-to-end encrypted

- **The web app in a browser**, including app.t3.codes and the page a machine serves itself. A
  browser can't hold the machine's key the way the apps do. Over HTTPS its connection is encrypted on
  the way, like any website, but a relay in between, such as T3 Connect, handles it as regular web
  traffic. At a plain HTTP address on your network it isn't encrypted at all. Use the desktop or
  mobile app when that matters to you.
- **[Guest links](./remote-access.md#guest-links)**, for the same reason: a guest opens them in a browser.
- **What a machine says about itself before you connect**: its name, ID, version, and whether it
  requires encryption. Something in between can read this and could change it. The time and size of your traffic are visible too, as with any connection.
- **Phone alerts, when you turn on agent activity.** To notify your phone, a machine sends T3 Connect
  each thread's title, model and status. See
  [Mobile notifications](./remote-access.md#mobile-notifications).
- **Machines running an older T3 Code**, which have no encryption key yet. The apps connect to them the
  way they did before. Update T3 Code on the machine, and your devices switch to end-to-end encryption
  on their own. Until a device has connected to a machine that way once, or paired with its link,
  something in between could hide the key and keep the connection unencrypted.

## Require encryption

To keep browsers from using your machines over T3 Connect or another network, turn on **Require
encryption** in **Settings → Sharing & access**. It applies to every connected machine you can
change; pick one at the top to set only that one. The desktop and mobile apps keep working anywhere. Browsers then work only on the same machine or over Tailscale, which encrypts the
connection itself.

If you forward a port yourself, for example with `ssh -R`, its traffic looks like it comes from the
machine itself, so this setting does not stop it.

[Guest links](./remote-access.md#guest-links) can stay on with it. Turning on one while the other is on asks
whether to keep both. If you do, guest links are the only connections from other networks that
aren't end-to-end encrypted.
