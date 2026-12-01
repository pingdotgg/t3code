# Encrypted relay

This companion forwards a local browser's T3 Code connection through OpenSSH to an existing server you own. It checks the SSH host key against a fingerprint you obtain from the host. Install it on the client with `npm install -g ./plugins/encrypted-relay`, or invoke `node plugins/encrypted-relay/relay.mjs` directly. It requires Node.js 22 or later and OpenSSH with `ssh` and `ssh-keygen` on the client's PATH.

1. On the host, run T3 Code on loopback. For example, use `t3 serve --host 127.0.0.1 --port 3773`. Leave T3 Connect and LAN access off if the SSH tunnel should be the only remote entry point.
2. From a trusted host console, get the SSH server's Ed25519 public key and its fingerprint. The default key location is `/etc/ssh/ssh_host_ed25519_key.pub`. Run `ssh-keygen -E sha256 -lf /etc/ssh/ssh_host_ed25519_key.pub` on the host. Transfer the **public** key and verify the fingerprint through a trusted channel. The SSH account must accept your SSH key and permit local forwarding to the T3 port.
3. In **Settings → Plugins**, enable **Encrypted relay** and fill in the SSH connection details. Generate the command and run it in a local terminal on the client. The companion uses your SSH agent or default SSH keys. Pass `--identity FILE` to add a key and `--ssh-port PORT` for a custom SSH port.

   ```sh
   t3-encrypted-relay --host host.example.org --user alice \
     --host-key ./host-ed25519.pub --fingerprint 'SHA256:<trusted-fingerprint>' \
     --remote-port 3773 --local-port 3773
   ```

   For a connection through an SSH jump host, enable **Use a jump host** in the form or add `--jump user@jump.example.org --jump-known-hosts ./jump_known_hosts` to the command. Use a known-hosts file whose entry you verified separately for that jump host. Both SSH accounts need a key that OpenSSH can use. The jump host forwards the destination SSH connection and sees its destination address, while the destination host key is still checked independently. For a jump server on a custom port, use `user@jump.example.org:2222` with a matching `[jump.example.org]:2222` known-hosts entry.

4. If your browser needs to pair, run `t3 pair` on the host and open the printed pairing URL in your client browser. Replace its host and port with `127.0.0.1` and the local port you chose. Keep the `/pair` path and token fragment. Use the same local URL on subsequent connects.
5. Press Ctrl+C to close the tunnel. Revoke the browser session in T3 Code if you also want to remove its pairing. To rotate the SSH host key, verify the new fingerprint through the host console before reconnecting.

OpenSSH encrypts traffic between the two machines, including HTTP and WebSocket traffic through this port. The browser and the T3 server each use a local loopback connection to SSH. The setup form generates a command without sending SSH details to the server. Disable the plugin to hide the setup form, and stop the local companion to close an open connection. The SSH jump host is separate from the T3 Connect relay. It requires an SSH-reachable host and a client that can run OpenSSH. Other routes, mobile clients without an SSH companion, and connections to model providers are outside the tunnel.

## Source

[M3 Code's encrypted remote control](https://github.com/MiaAI-Lab/m3code/blob/b04a1049af3a1d33ac37f7da6d01d90894575278/docs/user/encrypted-remote-control.md) pairs from Sharing & access and verifies a host fingerprint. This companion uses the SSH host fingerprint and leaves device pairing to T3 Code.
