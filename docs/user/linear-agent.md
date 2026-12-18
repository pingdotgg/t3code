# Linear agent

Assign a Linear issue to J4 Code, or @mention it in a comment, and J4 starts a chat or a
[pipeline](pipelines.md) run on your always-on host. Its transcript streams into Linear's agent
session on the issue, so your team follows the work without leaving Linear.

One Linear app belongs to one J4 Code host. It can be installed into many Linear workspaces. The
agent is off until you set it up and switch it on.

Set it up on web or desktop in **Settings → Source control & issues → Issue trackers → Linear**
(expand the row), or with **Set up Linear agent** in the command palette. On a headless host, use
[`t3 linear setup`](#command-line). Setup needs a connection that may change the host's settings;
other connections see it read-only.

The mobile apps show the agent's status, workspaces, master switch and team routes under
**Settings → Source control & issues**. In the iOS and Android app, pick a server there, not a
project. The first setup and reconnecting a workspace happen on web, desktop or the command line.

## 1. Make the host reachable

Linear sends events to your host, so it needs a public `https://` address that reaches this
server. J4 Code uses the host's one public address, the same one pairing links and other webhooks
use. Set it, or start a tunnel, in **Settings → Sharing & access → Public access** or with
`t3 environment public-url` and `t3 environment tunnel`; see [Expose this host](./expose-host.md)
for the options. The setup shows the current public URL and a button that opens those settings. **Check**
tests that the public URL answers and reaches this host, and shows the latency or why it failed.

A tunnel started with `cloudflared` quick mode or `ngrok` without a static domain gets a new address
on every start. Prefer a reserved zrok name, an ngrok static domain, Tailscale Funnel, or your own
domain.

If the public URL changes later, for example after a tunnel restart, the Linear settings and the
setup show a notice. Linear keeps posting to the old URL until you replace the webhook URL and the
redirect URIs in the Linear app with the new ones shown there. Then click **I updated the Linear
app**. On the command line, `t3 linear setup` prints the new URLs and asks you to confirm, without
asking for the app's secrets again. `t3 linear status` reports a changed public URL too.

While a tunnel is starting, the host has no public URL for a moment. The settings say the tunnel is
starting, and the agent receives events again once it is up. If the tunnel fails, or its command is
not installed, or no public URL is set, the notice says so and links to Public access.
`t3 linear status` reports the same.

## 2. Create the Linear app

Open <https://linear.app/settings/api/applications/new> as a workspace admin. J4 Code shows the
exact values to paste into the form:

- **Application name**. Developer name, Developer URL and Description can be anything.
- **Redirect URIs**, one per line: `<public URL>/api/linear-agent/oauth/callback` and
  `http://localhost:<port>/api/linear-agent/oauth/callback` (for installing from a browser on the
  host).
- **Webhooks**: turn them on. **Webhook URL** is `<public URL>/api/hooks/linear-agent/<secret token>`.
  The token is generated for you and is part of the address.
- **App events**: Agent session events, Inbox notifications and Permission changes.
  **Authorization events**: OAuth authorization events.
- Leave **Public** and **Client credentials** off.

The form has no field for scopes. J4 Code requests `read write app:assignable app:mentionable
comments:create issues:create` when you install.

Linear shows the **Webhook signing secret** on the form. Click **Create**, then copy the client ID and
client secret from the application page. Paste all three into J4 Code. Secrets are saved and never
shown again, only their last characters.

## 3. Install it

A Linear workspace admin approves the app. J4 Code installs it as an agent (authorization code with
`actor=app`). Client credentials are deliberately not offered, because they cannot act as an agent.

You can install the same app into several workspaces. Run the step again to add one, or after
rotating the secrets.

A workspace whose tokens stopped working shows **Needs reconnect**, and one where Linear revoked the
app shows **Revoked: reconnect**. Click **Reconnect** next to it, in the setup or in Settings, and
approve the app again.

**Disconnect workspace** revokes J4 Code's tokens for that workspace, ends its active Linear
sessions and deletes its team routes. Install it again to bring it back.

## 4. Route teams

Choose which teams the agent may work for. For each allowed team:

- **J4 project**: the project the work runs in. **From issue tracker binding**, the default, uses
  the project bound to the team in your issue tracker settings, then Linear's repository
  suggestions, and otherwise asks in the session.
- **Default pipeline**: what a session runs when nothing else says so. **None, start a chat** means
  a chat.
- **Permissions**: what the agent may do without asking. **Server default** uses the host's
  default. A managed policy can lower it.
- **Allowed Linear user ids**: leave it empty for the whole team, or list the Linear user IDs of the
  people who may start work, separated by commas. To find someone's ID, open their profile in
  Linear, press <kbd>Cmd</kbd>/<kbd>Ctrl</kbd>+<kbd>K</kbd> and run **Copy model UUID**.
- **Mirror linked threads**: on by default. A thread you link to an issue of this team shows up as
  a session on that issue in Linear. See [Threads started in J4 Code](#threads-started-in-j4-code).

Below the teams, **Linear project defaults** gives a Linear project its own pipeline. **Add**
searches the workspace's projects and asks for a pipeline. A default whose pipeline you deleted
shows **Pipeline missing**: sessions on that project's issues fail to start until you pick another
pipeline or remove the default.

### Threads started in J4 Code

A thread that was not started from Linear can still appear in Linear. When you link such a thread
to an issue in an allowed team, J4 creates an agent session on the issue, posts the whole
conversation so far, and keeps posting as the thread goes on. The session looks the same as one
that started in Linear. Messages you type in J4 Code appear as **From J4 Code**.

- Only links made after your host updated to a version with this feature are mirrored on their
  own. Mirror older threads with **Mirror to Linear** in the thread menu, the command palette or
  the linked issue. It asks which issue when the thread links several, and does nothing if the
  thread already has a session there.
- Agents can do the same with the `linear_agent_mirror_thread` tool.
- Turn **Mirror linked threads** off on a team to stop the automatic part. A link made while it
  is off stays unmirrored when you turn it back on. **Mirror to Linear** still works.
- People in Linear can reply, answer and stop the run, as in a session started there. They act
  with the thread's own permissions, not the team's **Permissions** setting, so use **Allowed
  Linear user ids** if not everyone on the team should drive your threads.
- A new run in a finished mirrored thread reopens its session. Unlinking the issue ends it.

### Spreading chats across machines

If you have linked other J4 Code machines, this host can hand them new Linear chats. The setting
appears in the Linear agent settings once a machine is linked. Under **Machines that take Linear
work** tick the machines that may run them; **This machine** is always
on. Only this host holds the Linear tokens and receives the webhook, so the other machines need no
setup beyond the link.

- A new chat goes to the ticked machine with the fewest active Linear sessions. Ties go to this
  host. Only machines that are reachable and linked with full access are considered; a link without
  full access is shown but cannot be ticked.
- The chat runs in a worktree of the same repository on that machine. If the machine does not have
  it yet, J4 clones it first (into the same folder under the home directory, else `~/<repo name>`).
- Follow-ups, answers, stop and **Open in J4 Code** all go to the machine the chat runs on. If it is
  offline, Linear says so and the chat stays there until it is back. Stop always works once you
  unlink that machine, though the chat may then keep running there.
- A chat that finished on another machine does not reopen when you continue it in J4 Code on that
  machine; continue it from Linear instead. Unlinking the issue there does not end it either.
- A second chat for the same issue on the same machine runs on this host, because the issue's
  branch is already taken there.
- Pipelines and the setup test always run on this host.
- Approvals on a chat running elsewhere must be answered in J4 Code on that machine; questions can
  be answered from Linear.

## 5. Chat or pipeline

For each session J4 decides, in this order:

1. The issue label `j4:chat` forces a chat.
2. The label `j4:pipeline/<name>` starts that pipeline.
3. Mention text `run <pipeline name>` (exact name, ignoring case) or `run pipeline <name>`.
4. The Linear project's default pipeline (set under **Linear project defaults**).
5. The team's default pipeline.
6. A chat.

After `run pipeline`, the name is the longest pipeline name the rest of that line starts with,
ignoring case, so `run pipeline Review on this issue` runs **Review**. If the label or
`run pipeline <name>` names a pipeline that doesn't exist, J4 asks in the session which pipeline you
meant. Plain `run <text>` that matches no pipeline is just part of the request.

## 6. Follow-ups, answers and stop

- **Follow-ups.** A message you send in the Linear session behaves exactly like sending from the J4
  Code composer to a running thread. While a run is active it steers it when the provider supports
  that, and otherwise queues after it.
- **Questions and approvals.** Answering a choice in Linear resolves the pending approval, question
  or pipeline gate.
- **Stop.** Stop in Linear interrupts the chat or cancels the pipeline and posts a final message.
  Stopping in J4 Code also posts "Stopped from J4 Code".
- **Links.** The Linear session shows **Open in J4 Code** (it opens for people signed in or paired
  on that browser) and **Pull request** links.
- **Issue state.** When work starts, the issue moves to the team's first "started" state and J4
  becomes the delegate if nobody is. J4 never changes the state when it finishes.

If the host is busy, a session waits and says so in Linear until capacity frees up. See
[Host capacity](host-capacity.md).

## 7. Test

The last step starts a session on an issue you name, or waits for your next mention. It ticks off
each stage: webhook received, signature verified, reply posted in Linear, work started. When the
work has started, open the thread or the pipeline run from there.

## Turning it off

- The **Linear agent enabled** switch stops the agent and keeps the setup.
- **Disconnect workspace** removes one workspace, as described above.
- **Remove** next to **Reconfigure** removes the whole setup: every workspace (with the same effect
  as disconnecting each one), the app's client ID and secrets, the public webhook token and the team
  routes. Set it up again from the start to bring it back.

## Security

- Off by default. A master switch turns it on and off without losing the setup.
- Only allowed teams, and, where you set them, allowed users can start work.
- Issue and comment text is untrusted. J4 passes it to the agent as quoted data, and neutralizes
  `$`, `@` and `/` so it cannot trigger commands, mentions or file references.
- Organizations can disable it with `limits.linearAgent: false` in a
  [managed policy](managed-policy.md). It is also unavailable when a managed policy turns off public
  access or webhook tasks.
- Webhooks are verified: the signature, a 60 second freshness window, duplicate rejection and the
  secret path token. Anything else is refused.
- If Linear revokes the app, or removes its access to a team, the workspace or team stops working
  and shows as needing a reconnect. Reconnect it from the same step.

## Troubleshooting

- **No session starts.** Linear disables a webhook after repeated failures. Re-enable it in the
  app's settings in Linear, then run the test again.
- **The URL check failed.** The address does not answer, the certificate is wrong, or it reaches
  another host. Check the tunnel or forwarding in Public access settings, and that it points to this host and port.
- **Invalid redirect_uri.** Register both redirect URIs shown in setup; the `http://localhost` one
  is used when you install or reconnect from a browser on the host.
- **Needs reconnect** or **Revoked: reconnect.** The workspace revoked the app or its tokens
  stopped working. Click **Reconnect** next to the workspace.
- **Queued.** The host is busy. The session starts when capacity frees up.
- **Plan not showing.** Linear's agent plan API is a technical preview and may change or be
  unavailable on your workspace. The rest keeps working.

## Command line

Run these on the host while J4 Code is running:

- `t3 linear setup`: the same steps as above, with hidden input for secrets.
- `t3 linear status`: state, public URL and its check, the tunnel, workspaces and routes.
- `t3 linear disconnect <org>`: disconnect a workspace by id, key or name. This ends its active
  sessions and deletes its team routes, like **Disconnect workspace**.

`t3 linear setup` refuses when a managed policy blocks the agent or turns off public access.
`t3 linear status` and `t3 linear disconnect` still work then, so you can see the state and revoke
access.
