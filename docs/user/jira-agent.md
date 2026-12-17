# Jira agent

Assign a Jira issue to an account, add a `j4` label, or comment `/j4 …`, and J4 starts a chat or a
[pipeline](pipelines.md) run on your always-on host. Progress, questions and the result come back to
the issue as comments, so your team follows the work without leaving Jira.

The agent uses a Jira account you already saved under **Settings → Source control & issues → Issue
trackers**, on Jira Cloud or Jira Data Center. It does not need an Atlassian app. It is off until you
set it up and switch it on.

> It has not been tested against a real Jira site yet, Data Center especially. Expect rough edges
> and tell us what you find.

Set it up on web or desktop in **Settings → Source control & issues → Issue trackers → Jira**
(expand the row), or with **Set up Jira agent** in the command palette. On a headless host, use
[`t3 jira setup`](#command-line). Setup needs a connection that may change the host's settings;
other connections see it read-only.

The mobile apps show the agent's status, master switch and project routes under **Settings → Source
control & issues**. Pick a server there, not a project. The first setup, reconnecting and adding
projects happen on web, desktop or the command line.

## Identity

Setup asks which saved Jira account is the agent and shows its display name and site. If you have
none yet, it links to **Add an account in Issue trackers**. It then asks: **Is this account only used by J4?**

- **Yes (bot account).** Assigning the issue to the account, @mentioning it in a comment, the labels
  below and comments starting with `/j4` all start work.
- **No (shared account, maybe your own).** Only labels and `/j4` comments start work. Assignment and
  @mentions are ignored, because they would fire on your own day-to-day work.

Every comment the agent posts starts with a "J4 Code" header line.

You can set up more than one agent account, each with its own settings. A Jira project can be
routed by only one agent account per site, and setup refuses a project another account on the same
site already routes.

## 1. Account

Pick the saved account and answer the question above.

## 2. Webhook

The agent works by polling Jira, so it runs with nothing more than an account. A webhook makes it
react within seconds and is needed for one thing: a `/j4` comment or @mention on an issue that has
no session yet. Polling cannot find those on new issues, so without a webhook comment-only starts
work only on issues that already carry a trigger (label or assignment). Setup says so.

For the webhook, Jira needs a public `https://` address that reaches this host. J4 Code uses the
host's one public address, the same one pairing links and other webhooks use. Set it, or start a
tunnel, in **Settings → Sharing & access → Public access** or with `t3 environment public-url` and
`t3 environment tunnel`; see [Expose this host](./expose-host.md). The public address can come from
your LAN, Tailscale, zrok, ngrok, or your own domain. You do not need T3 Connect. **Check** tests
that the address answers and reaches this host, and shows the latency or why it failed.

Then choose one:

- **Register webhook.** Needs Jira's global **ADMINISTER** permission. J4 creates the webhook
  `J4 Code agent (<host>)` with a generated secret, keeps it up to date when routes or the public
  URL change, and removes it when you remove the agent.
- **Show values to paste.** Without that permission, J4 shows the URL, secret, events and filter so
  a Jira admin can create the webhook, and remembers that it was set up by hand. If the public URL
  changes later, the settings show a notice with the new URL; click **I updated the webhook in
  Jira** once it is in.
- **Skip, polling only.** Relies on polling. Once a webhook is set up, this reads **Switch to
  polling only**, asks first, deletes the webhook J4 registered and forgets the URL and secret of
  one set up by hand.
- **Remove webhook.** Deletes the registered webhook but keeps the agent set up.

Jira must sign each delivery with the secret; J4 rejects unsigned ones. If your Data Center version
cannot sign webhooks, use **Skip, polling only**.

## 3. Projects

Choose which Jira projects the agent may work for. For each:

- **J4 project**: the project the work runs in. The default uses the project bound to the Jira
  project in your issue tracker settings.
- **Default pipeline**: what runs when nothing else says so. **None, start a chat** means a chat.
- **Permissions**: what the agent may do without asking. **Server default** uses the host's default.
  A managed policy can lower it.
- **Allowed people**: leave it empty for anyone with a Jira user account who can see the issue, or
  pick the people who may start work. Portal customers and apps never can.

## 4. Test

Comment `/j4 hello` on an issue in a routed project, or assign one to the account. The step ticks
off each stage live: event received (via webhook or via poll), comment posted, work started.

## What starts, steers and stops work

**Starts work**

- The issue is assigned to the agent account (bot account only).
- The label `j4`, `j4:chat` or `j4:pipeline/<name>` is added.
- A comment @mentions the account (bot account only) or starts with `/j4`, ignoring case and
  leading spaces.

**Steers work.** While a session is working or waiting for you, any other comment from a person
behaves like sending from the J4 Code composer: it steers the running turn, or queues behind it. If
a question or approval is open, replying with its number or option label answers it. Other text
answers a free-text question, or becomes a follow-up.

**Stops work.**

- Unassigning the account, if the session was started by assignment.
- Removing the label when no `j4`, `j4:chat` or `j4:pipeline/*` label remains on the issue.
- Commenting `/j4 stop`.

Stopping interrupts the chat or cancels the pipeline run and posts a "Stopped" comment.

### After a session has finished

Once J4 has posted its final answer or pipeline summary, hit an error or been stopped, plain
comments do nothing. A follow-up starts only with `/j4 …`, an @mention (bot account), re-adding the
label, or assigning the issue again. A chat follow-up continues the same J4 thread. If the new
trigger picks a pipeline, a new pipeline run starts. A chat continued from J4 Code itself also
continues the same thread.

## Chat or pipeline

For each start J4 decides, in this order:

1. The label `j4:chat` forces a chat. The label `j4:pipeline/<name>` starts that pipeline.
2. The text `run pipeline <name>` in the triggering comment, using the longest pipeline name that
   matches.
3. The text `run <name>` (exact pipeline name, ignoring case).
4. The project's default pipeline.
5. A chat.

Jira labels cannot contain spaces. A label matches a pipeline name ignoring case, and `-` and `_`
in the label count as spaces, so `j4:pipeline/code-review` runs **Code review**. If a name matches no
pipeline, J4 posts a comment listing the known ones.

## Trust and refusals

Each start, follow-up, answer and stop is checked against the person who made that change: the
comment author, or the person who changed the assignment or label. In order:

1. A [managed policy](managed-policy.md) may block the agent.
2. The master switch must be on for new work. Answers, follow-ups and stops on running work still
   count while it is off.
3. The issue's project must have a route that is turned on. Issues in other projects are ignored
   without a comment, since another agent account may handle them.
4. The person must be among the route's allowed people, if you set any. Changes Jira credits to
   nobody, to an app (such as an automation rule) or to a Service Management portal customer are
   always refused.

A refused trigger gets one short comment saying so and stays refused. Later comments cannot start
the work. Issue summary, description and comment text are untrusted: J4 passes them to the agent as
quoted data and neutralizes `$`, `@` and `/` so they cannot trigger commands, mentions or file
references.

## What shows up in Jira

- **In progress.** When work starts, J4 moves the issue to the first transition that leads to an
  "in progress" status, once, if the account is allowed. It skips this silently otherwise. It never
  changes the status when it finishes.
- **One status comment** with an **Open in J4 Code** link, and the plan (chat) or the pipeline steps
  with the current one marked. It is edited in place, at most every 30 seconds, and always shows the
  final state.
- **Questions, approvals and pipeline gates**: one comment each, with numbered options, mentioning
  the person who started the work.
- **The result.** A chat posts its final answer, truncated if long, with a link to J4 Code. A
  pipeline posts a summary with its pull requests. Errors and stops get their own comment.
- **Service Management.** On a Jira Service Management issue every comment is an internal note,
  never visible to the customer.

Reasoning and tool calls are not mirrored; open the thread in J4 Code for them. If the host is
busy, the session waits and says so until capacity frees up. See [Host capacity](host-capacity.md).

## Reconnecting and removing

- A token Jira rejects shows **Needs reconnect** in Settings, on mobile and in `t3 jira status`, and
  polling for that account pauses. Save a fresh token under Issue trackers, then click
  **Reconnect** (or run `t3 jira setup`).
- The **Jira agent enabled** switch stops new starts and keeps the setup. Running sessions finish
  or can be stopped.
- You can edit or delete a single route at any time.
- **Remove** ends the account's active sessions with a stop comment, deletes its routes, and removes
  the webhook J4 registered. The saved issue tracker account stays.

## Limits

- On Data Center, change history comes from the issue itself and is capped, so a very busy issue
  can drop old changes between polls.
- Comment-only starts need a webhook, as above.
- If an issue with running work is deleted or hidden from the account, its work stops without a
  comment.
- The host needs a public address for the webhook only. Polling needs none.

## Security

- Off by default; a master switch turns it on and off without losing the setup.
- Only routed projects, and where you set them, allowed people can start work.
- Webhooks are verified with the secret path token and the signature. Anything else is refused.
- Organizations can disable it with `limits.jiraAgent: false` in a
  [managed policy](managed-policy.md); the webhook then answers 403. It is also unavailable when a
  managed policy turns off public access or webhook tasks.

## Command line

Run these on the host while J4 Code is running:

- `t3 jira setup`: the same four steps as above, asking in the terminal. It also reconnects an account whose token you just refreshed.
- `t3 jira status`: state, accounts (with how to fix **Needs reconnect**), webhook mode, public URL, routes and active sessions.
- `t3 jira disconnect <account>`: remove an agent account by name or site, like **Remove**. The saved Issue trackers credential stays.

`t3 jira setup` refuses when a managed policy blocks the agent. `t3 jira status` and
`t3 jira disconnect` still work then.

## For agents

The MCP tools `jira_agent_status`, `jira_agent_test` (pass `issueKey` or `start` to begin a setup
test, or call it bare to read its progress) and `jira_agent_sessions` expose the same state to
agents running in J4 Code.
