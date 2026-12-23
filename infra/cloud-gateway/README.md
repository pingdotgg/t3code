# Cloud gateway (prototype)

Runs T3 Code threads on machines in the cloud, so they keep going while your computer is off. To the web app it looks like one more environment.

**This is a working prototype, not production code.** [What is missing](#what-is-missing) lists what has to change first.

```
app  --T3's own protocol-->  Hub (one small Cloudflare object per user, asleep when idle)
                               ^  thread list, history, waiting messages, step record, saved copies, one timer
                               |  machines dial out to it; they have no open port
                             box (a VM)  >  slots: one ordinary T3, agent, folder and memory limit per thread
```

A machine can die at any moment without losing the thread. T3 Code runs unmodified inside.

| File                              | Job                                                                                                   |
| --------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `src/worker.js`                   | Front door. Checks who is calling, passes the rest to that user's Hub.                                |
| `src/hub.js`                      | Talks to apps like a T3 environment. Stores each message before acting on it. First-time image build. |
| `src/fleet.js`                    | Boxes and slots: start, wake, sleep, replace, spares.                                                 |
| `src/policy.mjs`                  | Decides which box, and when to start or stop one. Pure functions plus every setting.                  |
| `src/steps.js`                    | The record of every step. Holds a repeat of a step whose outcome is unknown.                          |
| `src/models.js`                   | Model calls. Machines never hold a model key.                                                         |
| `src/link.js`                     | Receives "Move to cloud" and other work from a linked T3 Code. Checks what each link may do.          |
| `src/tools.js`                    | The thread and subagent tools for linked computers and for threads on other cloud machines.           |
| `src/options.js`                  | Every part that can be switched, with its default. Also checks and stores API keys.                   |
| `src/google.js`                   | Signs in Antigravity on one machine, through T3's own sign-in screen.                                 |
| `src/net.js`                      | Joins machines to the user's Tailscale network.                                                       |
| `src/admin.js`, `site/fleet.html` | The dashboard at `/fleet`.                                                                            |
| `src/boat.js`                     | The only file that knows the machine provider, Boat. Uses the user's own key.                         |
| `src/account.js`                  | Each user's Boat and GitHub accounts, encrypted.                                                      |
| `src/github.js`                   | Repository list, new repositories, and the only way machines reach GitHub.                            |
| `src/github-tcp.js`               | The way to GitHub when Cloudflare's shared addresses are refused, and for large pushes.               |
| `src/progress.js`                 | What a waiting person sees, step by step.                                                             |
| `src/light.js`                    | Everything that must not start a machine: naming, archiving, deleting, projects, settings, pictures.  |
| `src/repo.js`                     | A project before any machine is involved: branch, files and search come from GitHub.                  |
| `src/pulls.js`                    | The Pull requests page, straight from GitHub.                                                         |
| `vm/box.mjs`                      | One per VM: starts and stops slots, reports load, carries SSH.                                        |
| `vm/slot.mjs`                     | One per thread: starts T3, records steps, saves the copy.                                             |
| `vm/work.mjs`                     | Saves and restores the code: unpushed commits, staged, unstaged, untracked, stashes, extra checkouts. |
| `vm/changes.mjs`                  | What a subagent changed, as one patch for the checkout it was started from.                           |
| `vm/brief.mjs`                    | Writes what a resumed agent is told, after checking the real state.                                   |
| `vm/rules.mjs`                    | Is a step read-only, local, or could it have reached the outside world?                               |
| `vm/hook`, `vm/sh`, `vm/bashenv`  | What Claude Code and Codex call before and after every step.                                          |
| `scripts/relay.mjs`               | Makes the model calls from a computer you own, so the key never leaves it.                            |

## Options

All on the dashboard, `/fleet`, under Options. The defaults are what a new user gets.

| Option                                        | Default      | What it does                                                                                 |
| --------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------- |
| Claude and GPT use                            | own API keys | Or a proxy on a computer you own. **For demos only:** a product may not pass plan logins on. |
| Antigravity                                   | off          | Google's own program, unmodified. Sign in once in the app, or add a Gemini key.              |
| Let my other machines start work here         | on           | Agents on linked computers can start threads and subagents here.                             |
| Bring sub-agents' edits back                  | on           | A finished subagent's answer says how to fetch its changes as a patch, valid for 7 days.     |
| Let cloud threads use more cloud machines     | on           | A thread here can start subagents on other machines of the same user.                        |
| Put my cloud machines on my Tailscale network | off          | Machines join when they start and leave when they are given up.                              |

A subagent starts from the code of the thread that asked for it, unpushed commits and uncommitted edits included. T3 sends it as a git bundle, and the gateway keeps that until a machine is chosen.

## Rules the code keeps

1. A message is written down before anything else happens. T3 ignores a command it has already seen, so resending is safe.
2. A step that is not read-only runs only after the Hub has stored that it is about to. No answer, no step.
3. Before a step that could reach the outside world, the work that led to it is saved.
4. Every placement of a thread raises its lease number. A run with an older number is told so, hands over how its last steps ended, deletes its folder and stops.
5. A slot that cannot reach the Hub pauses itself after 11 s. The Hub never replaces it before 15 s, unless the provider says the VM is off.
6. T3 decides how to continue an interrupted turn. The gateway only adds the record to what the agent reads.
7. After a crash, an exact repeat of a step whose outcome is unknown is held until the user writes in the thread again. An agent's own check can be wrong: in testing one looked in the wrong place, took the empty answer as proof, and sent an announcement twice.
8. The gateway's own downtime never counts as a machine's silence.
9. Every waiting state has an expiry.
10. A machine belongs to one user for its whole life. Each user has their own Hub, and a machine's token works only with that Hub.
11. The app always gets an answer. Whatever breaks, the request that caused it is told so.
12. A thread with no machine on record cannot be let in by a machine that comes back late.
13. A key, or a sign-in, never reaches a machine that does not need it. API keys stay in the gateway. A Google sign-in stays on the machine where it was made.
14. The shared machine image is never signed in to anything.

## Traps

- T3 announces an archived thread as "removed" from the active list. Only its own `deletedAt` means deleted.
- After a deploy, a restarted Durable Object can come back on the old version for up to 30 seconds.
- GitHub limits git traffic per address and answers Cloudflare's shared ones with 429 for five minutes at a time. `src/github-tcp.js` goes out over a socket instead, from other addresses.
- Boat swaps `/home/user` underneath running programs a few seconds after a cold start. Slots live in `/srv/t3cloud`.
- Codex drops the first output of a command from its live stream, so the shell itself keeps a copy.
- T3's streams stop after one chunk unless the client answers each chunk with an `Ack`.
- Several updates in a row trip systemd's start limit and leave a machine's service off for good. `StartLimitIntervalSec=0` prevents it.
- systemd's `MemoryHigh` freezes a leaking thread instead of ending it. Use `MemoryMax` alone.

## What is missing

- **Accounts.** Each person has one fixed pairing code. It should be T3 Connect sign-in.
- **Encryption.** Boat and GitHub logins are encrypted, saved copies of threads are not.
- **GitHub access.** It uses a personal token. It should be a GitHub App.
- **Real API keys.** Anthropic, OpenAI and Google each refuse a wrong key, and swapping the key in was checked against a stand-in. No real key has been used.
- **Antigravity and Tailscale for real.** The Google sign-in was tested up to Google's page and a wrong code. Tailscale was tested with a Headscale server, not with Tailscale's own service.
- **Work from the cloud to a home computer.** The gateway cannot reach one yet. It needs T3 Connect or Tailscale.
- **Isolation.** Threads on one machine share one Linux user. They always belong to the same person.
- **Held repeats.** Only an exact repeat of a step is held. The same act done another way is not.
- **Untested.** Git LFS, very large repositories, Safari and real phones.
- **Style.** Plain JavaScript written for speed of change. A real version would be TypeScript with Effect, like `infra/relay`.

## Try it

You need Cloudflare and Boat accounts, and `gh` signed in.

1. Set `HUB_URL` in `wrangler.jsonc` to your Worker's address.
2. Build the web app with the cloud screens: `vp run --filter @t3tools/web build`.
3. Run `scripts/deploy.sh`, then set `OWNER_TOKEN` and `SESSION_KEY` with `npx wrangler secret put`.
4. Connect the accounts: `HUB=<address> TOKEN_FILE=<file with OWNER_TOKEN> BOAT_KEY_FILE=<file> node scripts/connect.mjs`.
5. For models, add your API keys on the dashboard under Options. For a demo, choose the proxy there and run `scripts/relay.mjs` with `MODEL_BASE_URL`, `MODEL_KEY_FILE` and `MODELS`.
6. Open `<address>/pair#token=<OWNER_TOKEN>`. The first thread waits while the machine image is built.

`node --test test/work.test.mjs` breaks a checkout in every way the gateway claims to carry, saves it, restores it elsewhere and compares.
