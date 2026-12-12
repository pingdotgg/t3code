# Codex

Use your ChatGPT plan or an existing Codex CLI login to code in T3.CodeShip.

## Connect with ChatGPT

Connect during onboarding or in **Settings → Providers & models**. For a remote machine,
select that environment first. T3.CodeShip handles Codex installation; sign in on
OpenAI and allow sharing of your ChatGPT plan.

Manage shared usage and credits in ChatGPT through **Manage usage** in T3.CodeShip.
Codex's built-in subagents are unavailable with ChatGPT sharing. If a request uses
another feature that ChatGPT sharing does not support, use another provider for
that request.

Fast and Ultrafast speeds are unavailable with this connection. To use the speed
options your account supports, [use an existing Codex login](#use-an-existing-codex-login).

When reconnecting, choose the same account in T3.CodeShip and on OpenAI's sign-in
page. Disconnecting stops running threads but keeps their history and lets you
reconnect later.

If **Auto** cannot match a shared ChatGPT connection to its workspace, signing in
just to read limits won't resolve it. A single email can belong to several workspaces.
On the environment where the thread will run, [add a Codex account with its own login](#use-an-existing-codex-login)
and sign in to the workspace with the plan you want to use.

If remote sign-in cannot return automatically, paste the full URL from the final
localhost page into the sign-in panel, even if that page could not load.

## Use an existing Codex login

T3.CodeShip can use your installed Codex and its existing login. Run `codex login`
on the environment's machine to sign in. [Provider setup](./install.md#providers)
covers installation and custom configuration.

With **Binary path** left empty, T3.CodeShip runs the `codex` on that machine's `PATH`.
When there is none, it runs its own copy of Codex with the same login. If it has no
copy yet, the provider's settings offer **Install Codex**. When T3.CodeShip uses its
own copy, updating the app also updates that copy if the app ships a newer Codex
version. With automatic provider updates enabled, it also installs stable Codex
releases between app updates. Signing in through those settings selects a private
login for the app. Running chats can use the previous account until the new login is saved.

Running `codex login` does not change a managed ChatGPT connection. In
**Settings > Providers & models**, add a Codex instance, choose **Configure manually**,
and complete the wizard. Then select that instance from the thread's model
picker. See [Use multiple accounts](#use-multiple-accounts).

## Allow more time for provider checks

If an authenticated Codex installation reports “Timed out while checking Codex
app-server provider status,” set `T3CODE_CODEX_PROBE_TIMEOUT_MS=60000` in the
T3.CodeShip server's environment and restart it. See [Provider check timeouts](./install.md#provider-check-timeouts)
for configuration and other providers.

## Generate images

Codex can generate images directly in a T3.CodeShip thread when your Codex version,
model, and account support native image generation.

If Codex reports that its image tool is unavailable, image generation may be
disabled in its configuration. In **Settings → Providers & models**, edit your existing
Codex provider and add this to **Launch arguments**, keeping any other arguments:

```text
-c features.image_generation=true
```

This enables the feature for that T3.CodeShip provider without changing your shared
Codex configuration. You do not need another provider instance or a separate image
API key. The flag does not add image support to an unsupported model or account.

Launch arguments apply to Codex sessions started after you save them. Start a new
thread with the same Codex provider and ask it to generate an image. The completed
image appears in the thread.

## Which instructions generated metadata uses

T3.CodeShip uses your selected account, repository instructions, and applicable policy
when it generates titles, branch names, commit messages, pull request text, review
guides, and manual step reviews. The metadata runtime skips the personal
`AGENTS.md` in your Codex home and disables MCP servers for these requests.
Standard desktop and standalone server installations select the bundled runtime
automatically. Source checkouts use the regular Codex executable. If you set a
custom binary for an account using native sign-in, T3.CodeShip uses that launcher.
You can enable metadata mode for the launcher with a compatible host override.
Interactive chats use your usual Codex launcher and instructions.

See the [host provisioning guide](../operations/codex-metadata/README.md) for the
override and installation details.

## Use multiple accounts

Add another ChatGPT account in **Settings → Providers & models**, then select the account
from the thread's model picker. Compatible accounts can continue the same thread.
Every account uses the `AGENTS.md`, skills, and configuration in `~/.codex`,
including its [MCP servers](./mcp.md); each added account signs in to those servers
on its own. Connecting accounts through T3.CodeShip leaves your CLI login unchanged.

### Multiple CLI logins

A shared Codex home with a shadow home lets work and personal accounts continue
the same threads. The accounts share Codex sessions and configuration while keeping
their own login and available models.

Keep your first account in `~/.codex`. On the environment's machine, sign the
second account into a fresh directory:

```bash
mkdir -p ~/.codex_personal
CODEX_HOME=~/.codex_personal codex login
```

Then add a second Codex instance in **Settings > Providers & models**:

| Instance       | CODEX_HOME path | Shadow home path    |
| -------------- | --------------- | ------------------- |
| Codex Work     | `~/.codex`      | Leave empty         |
| Codex Personal | `~/.codex`      | `~/.codex_personal` |

Both instances must use the same **CODEX_HOME path**. T3.CodeShip prepares the shared
state in the shadow directory; do not populate it by copying your whole Codex
home. On Windows, changes an account makes to shared configuration reach the shared
home when T3.CodeShip next prepares that account, including on provider refresh.
Files larger than 1 MiB are kept as backups instead of adopted into the shared home.
If both copies changed, or T3.CodeShip cannot tell where a copy came from, it keeps
the account's copy with a `.t3-backup-<time>-<id>` suffix and uses the shared one. Existing
copies in a shadow directory are also kept aside this way rather than deleted.

The shadow account needs its own `auth.json` file. If Codex uses an OS credential
store, configure file storage for this setup. See
[OpenAI's credential storage guide](https://learn.chatgpt.com/docs/auth#credential-storage).

Use a completely separate **CODEX_HOME path**, with no shadow home, when you want
separate Codex sessions and configuration. That instance cannot continue threads
from the other home.

## Switch accounts in an existing thread

Choose the other account from the thread's model picker. T3.CodeShip offers compatible
Codex instances that share the thread's **CODEX_HOME path**. Changing accounts does
not move the conversation into a separate Codex home.

If the account is missing from the picker, compare the home paths in provider
settings. If two instances show the same unexpected account or models, check their
reported accounts, refresh provider status, and confirm the second instance has
its own shadow path and login. A shadow-home conflict usually means the directory
contains a copied Codex setup. Use a fresh shadow directory and sign in again.

## Answer questions while Codex works

Codex can ask a question and keep working. Answer it in the thread's question
panel. The answer becomes a new message: it reaches the active turn, or starts
another turn if Codex has finished. Unanswered questions survive reconnects.
If you do not want to answer, dismiss the question from its panel. Dismissing
closes it without sending anything to Codex. This requires a Codex version that
supports async questions.

## Approve app access

Codex tools can request access to another app. Respond to the named app's request
in the thread on web, desktop, or mobile. Some tools offer access for one request,
the current session, or permanently. See [Permission modes](./permission-modes.md)
for command and file approvals.

## Sign in to an MCP server

When an MCP server you added to Codex needs you to sign in, the thread shows a notice with
**Sign in**; on mobile, tap the notice. Approve access on the page it opens. Your browser then goes
to a page that may not load, especially when Codex runs on another machine: copy that page's
address, paste it into T3.CodeShip, and choose **Finish sign-in**. Codex reconnects the server in that
thread and keeps the sign-in for other threads on the same Codex instance; an instance with its own
home, such as a second account, may need to sign in separately. Signing in needs permission to
manage providers.

## Use the OpenAI Chrome extension

Connecting ChatGPT in **Settings → Providers & models** signs in the Codex provider.
Using your signed-in Chrome profile through the extension requires a browser
connection for the current Codex thread.

If a T3.CodeShip thread reports `The browser access host is unavailable`, its browser
host is unavailable; this does not identify an extension connection failure.
For a task that requested Chrome, follow [OpenAI's setup guide](https://learn.chatgpt.com/docs/chrome-extension),
then select Chrome in a Codex chat in the ChatGPT desktop app.
If the task runs on a remote environment, `localhost` in the desktop browser
refers to your computer. Forward the remote page's port or use a URL reachable
from your computer before repeating the task. Connecting to T3.CodeShip through a
relay or tunnel does not by itself expose that page. T3.CodeShip's built-in browser
preview uses its own browser session.

## Use Daybreak

Models with cyber access programs show a Cyber Access option in the model
options. It starts on Standard, or on Daybreak when `config.toml` in your Codex
home sets `daybreak = true` or the model only runs under Daybreak. Your choice carries
over to new threads. Custom models do not offer it. If Codex rejects a turn
because your login lacks the program, switch Cyber Access back to Standard or
sign in to Codex with an account that has it.

## Codex says I hit a usage limit

When Codex stops on a usage limit, the thread names the window that ran out and
when it resets, when Codex reports them. Send the message again after the reset. On a workspace plan the
message also says whether your workspace owner needs to add credits or raise the
spend limit to continue sooner.

An account you connected with ChatGPT can stop on its plan's limit or on the cap you set for
T3.CodeShip in ChatGPT's usage settings. T3.CodeShip knows when either resets only on a machine
that reads the account's limits, so choose **Read limits** for the account under
**Usage → Limits** on each machine that runs its threads. With the reset known, choose
**Switch to another account, else resume when the limit resets** under **Settings → Threads →
When a thread hits a usage limit**. A stopped thread moves to an account with room or resumes
at the reset.

An **Auto** thread normally stays with its current provider. New Auto chats
and tasks start wherever the most allowance remains, so they start on another provider while no
Codex account has room.

Without automatic switching, pinned threads and delegates stay on the selected
provider until you choose another. The composer shows the first reset and offers **Continue on**
for accounts that can run now. Choosing one resumes the conversation and sends queued messages
that followed the old selection to the new account. Messages queued with their own pick normally keep it.

With **Switch to another account, else resume when the limit resets** enabled, CodeShip checks usage again before starting each queued
message, including after a wait for a repository slot. If the selected account has reached a
limit, CodeShip can switch to another eligible account or provider. An interrupted turn gets
its continuation first. If no account has room, the message stays queued until a retry.

### Keep working on prepaid credits

When an account's plan usage is used up but it still has prepaid credits, T3.CodeShip starts no
turn on it, because that turn would spend your money. To allow it, enter how many credits it may
spend under **Spend prepaid credits** for the account in **Settings → Providers & models**, on
each machine that runs its threads. New work still goes first to an account whose plan has room,
and runs on this account's credits only when none has. With **Switch to another account, else
resume when the limit resets** on, that includes other providers: a new thread, and an **Auto**
thread that has already run, move to another provider's account with plan usage left before they
spend the credits. The credits are spent only when no provider has plan usage left, or for a thread
pinned to this account.

T3.CodeShip counts how far the account's balance falls from then on, from any use of the account,
and starts no new turn on credits once it has fallen by the cap. Before a turn starts on the
account, it reads the account's usage again if its last reading is more than two minutes old. A
turn already running stops, with the same explanation, as soon as a reading shows the cap reached
or the plan used up for work the credits do not cover, so the count can pass the cap only by what
that turn spent between two readings. The count survives restarts; clearing the cap turns spending
off, stops the turns running on credits, and the next cap counts from zero. Spending also stops
when the credits, or the monthly credit limit you set in ChatGPT, run out. What is left of the cap
shows under it in Settings, and on the account in the mobile app's provider settings.

A thread that may spend the credits and was stopped by the plan's usage limit continues on them,
or moves to another account it may spend them on, without waiting for the reset, when stopped
threads resume or switch accounts for you. An **Auto** thread moves to another provider's plan
usage first, when one has it left (**Settings → Threads → When a thread hits a usage
limit**).

To let only some threads spend the credits, add their ids to the account's `spendCredits` entry
in `settings.json`, as `"spendCredits": { "capCredits": 3000, "threadIds": ["<thread id>"] }`.
The delegates those threads start may spend them too; forks, side chats and other threads may
not. Agents can see each account's cap, what is left of it, and the threads it covers, but only
you can set it.

### ChatGPT's app limit

ChatGPT can also stop an account you connected with ChatGPT while its plan still has room: a
limit on apps that use the plan, which no ChatGPT setting raises. The thread then says
**ChatGPT's app limit stopped this account**, and **Usage → Limits** lists the account as held.
The next turn tries a held account again after an hour; choose **Try again** in the thread or
under **Usage → Limits** to release it at once. An agent can do the same through T3.CodeShip's
tools.

The limit does not apply to Codex's own login. To keep working on the account, choose **Switch
sign-in**, or set the account's **Sign-in** to **Codex's own login** in **Settings → Providers &
models** on the machine that runs its threads, then sign in there as that account. The first
Codex account on a machine shares the Codex CLI's login unless you turn on **Private login**, which
signs it in on its own. Changing an account's sign-in releases its hold. Until a turn runs on the
account again, **Manual steps** lists it too.

## Send feedback to OpenAI

In an existing Codex thread, send `/feedback` with an optional description, for
example `/feedback The agent stopped before finishing the tests`. This uploads
the conversation and Codex logs to OpenAI. The returned thread ID can be shared
with OpenAI support.
