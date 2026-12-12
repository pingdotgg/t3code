# Run the isolated Muse pilot

From the repository root with dependencies installed, run `node apps/server/scripts/muse-pilot.ts`. This starts a loopback MCP server and an SDK client in a disposable environment. It uses the real agent bridge and thread orchestration with a test provider host. It requires no Muse account, API key, tunnel or running T4 installation.

The client subscribes to `t4://muse/pilot`. A new T4 thread triggers a resource update. The client collects the synthetic challenge once and posts its answer. The run succeeds only if the thread completes with exactly one matching assistant reply. A missing event times out. There is no scheduled inbox check.

The output identifies the local stand-in, whether the server attempted a notification, the delay from opening the task to pickup and the total time through checking the completed thread. These timings describe this run only. A notification attempt alone cannot establish that a remote client received it.

## Exercise a separate client

Run `node apps/server/scripts/muse-pilot.ts --listen` to wait up to five minutes for one other local MCP client. The command prints the path to a temporary, owner-only connection file containing the loopback URL and Authorization header. Keep the file private. Keep the credential out of prompts and logs. For a remote test, use the dedicated HTTPS mode below. Closing the process invalidates the grant.

1. Connect using Streamable HTTP with the header from the file on every request. Subscribe to the resource above. The pilot also signals a task that was ready before subscription.
2. On the update, call `t3_bridge_inbox` with agent `museBot`. The single text challenge includes a random value. Only its thread ID, text and timestamp carry task data. The grant excludes company files, attachments, other tasks and general T4 tools.
3. Call `t3_bridge_reply` with the same agent, the returned thread ID, the requested value as text and `done` set to true. The pilot accepts one final answer. If delivery is uncertain, stop and check the report before seeking authorization for another live run.

To stop an unfinished pilot, press Ctrl+C in its terminal. Normal shutdown removes its temporary settings and test workspace. For regression coverage run `vp test run apps/server/scripts/muse-pilot.test.ts`.

## Temporary HTTPS for one pilot exchange

Use this mode only for an authorized external trial. The [localhost.run relay](https://localhost.run/docs/security) terminates TLS and can see the synthetic task, disposable bearer credential and reply. Only the pilot’s ephemeral loopback port is forwarded. The normal T4 installation, OAuth endpoint, files and other tools are outside the pilot.

- Run `node apps/server/scripts/muse-pilot.ts --https` to exercise the HTTPS route with the local stand-in. It closes after the exchange and never contacts Muse.
- Run `node apps/server/scripts/muse-pilot.ts --https --listen` to reserve a fresh connection for a separate client. Use the URL and Authorization header from the private file in the client’s secure connector settings. The address and credential change every run. The same subscription and reply steps apply. If the client requires OAuth or cannot accept an Authorization header, leave the test incomplete. Never put a token in the URL or grant access to the normal T4 server.

The pilot starts OpenSSH with a pinned service key, no user identity and one reverse port forward. It checks an unauthenticated HTTPS challenge specific to the running process before making the grant available. A mismatched route, missing forwarding headers or a disconnected tunnel fails the run. If the key changes, verify the replacement against the [published fingerprint](https://localhost.run/docs/security) before updating the pin.

HTTPS listen mode allows ten minutes including startup and connector setup. Completion, timeout or Ctrl+C closes SSH and removes the private file. Remove any temporary credential and connector from the client as well. A new URL requires a new connection. Never repeat a prompt when a previous delivery is uncertain.

Use a connector that can send a Bearer header. A website password saved in Muse's secure store is for browser login forms. It cannot authorize MCP requests. Use only a secure connector credential field scoped to the pilot host.

The report counts requests to `/mcp` after the task opens. It excludes the tunnel's initial route check. A rejected route, browser origin, missing credential and incorrect credential have separate counts. An authenticated request can still fail the MCP handshake. Check initialization, pickup and the verified thread reply separately. Counts do not identify the caller.

## Reuse a Tailscale Funnel address

On Linux, `node apps/server/scripts/muse-pilot.ts --funnel` runs the SDK rehearsal through the machine's HTTPS name on port 10000. It uses separate MCP sessions for pickup and reply to exercise clients that start a process per tool call. Both sessions share one task and only one reply can complete it. Add `--listen` for one authorized external client. The public address stays the same across runs. Each run creates a fresh key and task and serves only while the private socket is open.

The command expects an existing Tailscale Funnel mapping from `/t4-muse-pilot` to `unix:$XDG_RUNTIME_DIR/t4-muse/pilot.sock`. Funnel strips the path prefix, so the client uses `https://<machine>.<tailnet>.ts.net:10000/t4-muse-pilot/mcp`. Keep the socket directory private to the host user. The command never changes Tailscale configuration.

Check `tailscale funnel status` first. Enabling Funnel on a private port can publish other handlers on that port. Only use a dedicated port or an already public port whose owner has reserved this path. The mapping persists when the pilot ends. To retire just this mapping, verify its target and run `tailscale funnel --https=10000 --set-path=/t4-muse-pilot off` with the same privileges used at setup. Avoid a port-wide reset.

An on-host check can follow private DNS. Check the same address from outside the tailnet without a key or redirects. Expect HTTP 401 and a matching `muse-pilot-` challenge before proceeding. Account for any manual probes in the missing credential count.

## Test one automatic browser trigger

Use `node apps/server/scripts/muse-pilot.ts --funnel --listen --automatic` for an authorized live arithmetic trial. This is a disposable test. It needs one connector setup message and one automatically dispatched message. Use a dedicated Muse chat in the host's signed-in T4 Preview and keep the host tab open.

1. Ask Muse to create only the temporary connector named by the command for the exact MCP URL. Use secure API-key entry. Wait for setup to finish without requesting any tool calls.
2. Verify the selected chat contains the matching connector and has no draft, attachments or dialogs. Evaluate the generated `wake.js` once in that tab through the host Preview. The file contains a fixed test request and a run identifier. Keep the separate connection file out of the page.
3. After the terminal reports that the browser is armed, type `start` within two minutes to create the T4 task. This simulates Send. The pending browser request receives the run identifier when the bridge opens that task. Only the Muse tab sends the fixed instruction. The authenticated inbox supplies two numbers and the grant accepts only their correct sum.
4. Check the result for `wakeSent`, actual pickup, one matching thread reply and `localStandIn: false`. A signal alone proves neither dispatch nor pickup. If a confirmation appears, stop and record it. Preserve account permissions. Disconnect the temporary connector after the test.

Interacting with the tab before dispatch, navigating away or a timeout can cancel the listener. Stop the pilot with Ctrl+C. A failed attempt can leave a draft in the tab. Check it before continuing and avoid a second send if delivery is uncertain.

## What this proves

The SDK rehearsal exercises the server. The browser trial checks one real exchange after setup. It does not establish reliable delivery across restarts, unattended operation after closing the host tab or confirmation behavior for other tasks. [Meta describes its approval controls](https://www.meta.com/help/superintelligence/1385290430137537/). Keep the general T4 MCP endpoint and personal data out of the trial.
