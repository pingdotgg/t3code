# Dum-E roadmap

What we want to do next, in order. Each item gets its own detailed plan when we start it.

## 1. Rename to Dum-E (next)

Rename the app, CLI, background service, packages, data folder, GitHub repo and local folder.
Detailed plan: [rename to Dum-E](docs/superpowers/plans/2026-12-30-rename-to-dum-e.md).

## 2. Branding

**Status:** done, except the layered macOS 26 icon. Design: [Dum-E rebrand](docs/superpowers/specs/2026-12-31-dum-e-rebrand-design.md).

Still to do: check the layered macOS 26 icon. The build compiles it from `assets/brand/mac/Dum-E.icon` when Xcode 26 is
present, but no build with Xcode has run yet. Look at it in the Dock in light, dark and tinted appearance.

## 3. Agent controls, overnight work and orchestration

**Status:** planned, not started.

**Goal:** approve a short list of tasks in the evening and wake up to checked, reviewable changes, with agents
you can limit, stop and explain. Expect several small changes per night, or a rough first version of a new
app, not a finished product.

**Already built, so do not rebuild:** durable workflows, scheduled tasks and webhooks, delegation to other
models, one prompt to several models, forks and side chats, worktrees, linked machines, permission modes,
managed policy, checkpoints and revert, secret storage, the MCP gateway, usage limits, keep-awake, restart
recovery, inline diff comments, review guides, and pull request watching that wakes the agent.

**Depends on:** workflows, scheduled tasks and milestones. They stay while this section is planned.

### Order of work

Work from top to bottom. Safety comes first, then what overnight runs need, then daily comfort. Within a
stage, short items that unblock others come first. Finish a stage's check before starting the next.

Times are rough estimates of an agent's working time to build and test each item. They are not measured, and
leave out your review and the trial nights.

**Stage 0: today, no code (you)**

- Change the default permission mode from Full access to Auto. OpenCode has no Auto and asks instead.
- Move API keys out of project folders and their parent folders.
- Set a spending cap at every provider that offers one, and protect `main` on GitHub.

**Stage 1: make agents safe to leave**

| #   | Feature                         | Importance | Build and test |
| --- | ------------------------------- | ---------- | -------------- |
| 3.1 | Supervised mode fix for Codex   | High       | 15-30 min      |
| 3.2 | Deny list and enforcement panel | High       | 1-2 hours      |
| 3.3 | Run limits and Stop everything  | High       | 1-2 hours      |

Move on when: a blocked command stays blocked for each agent through Dum-E, and Stop everything works from a
remote client.

**Stage 2: make a night work**

| #   | Feature                                | Importance | Build and test |
| --- | -------------------------------------- | ---------- | -------------- |
| 3.4 | Usage-limit recovery and quota gates   | High       | 1-2 hours      |
| 3.5 | Worktree ports                         | High       | 15-30 min      |
| 3.6 | Secret scan and commit links           | High       | 30-60 min      |
| 3.7 | Overnight build, check and review loop | High       | 1-2 hours      |

Move on when: two or three trial nights on low-risk tasks finish without help, and nothing reaches `main`.

**Stage 3: see and steer the night**

| #    | Feature                             | Importance | Build and test |
| ---- | ----------------------------------- | ---------- | -------------- |
| 3.8  | Evening planning and morning report | High       | 1-2 hours      |
| 3.9  | Decision log                        | Medium     | 45-90 min      |
| 3.10 | Telegram remote control             | High       | 3-5.5 hours    |

Move on when: for a week, you can decide what to merge from the report and answer questions from your phone.

**Stage 4: better days**

| #    | Feature                              | Importance | Build and test |
| ---- | ------------------------------------ | ---------- | -------------- |
| 3.11 | Plan mode in the web app             | Medium     | 45-90 min      |
| 3.12 | Cost per thread and project          | Medium     | 30-60 min      |
| 3.13 | Approved rules and personal settings | Medium     | 30-90 min      |
| 3.14 | More task sources                    | Low        | 30-90 min      |

Move on when: each item is used in normal work before the next starts.

**Stage 5: only if still missed**

| #    | Feature          | Importance | Build and test |
| ---- | ---------------- | ---------- | -------------- |
| 3.15 | Compare attempts | Low        | 1-2 hours      |
| 3.16 | Overlap warnings | Low        | 45-90 min      |
| 3.17 | Attention board  | Low        | 1-2 hours      |

Plan mode (3.11) depends on nothing else, so it can move up if you want a quick visible gain.

For overnight features (3.4, 3.7, 3.8), prototype in `~/.dume/workflows/` first, and change the app only where
a workflow file is not enough. Server paths below are relative to `apps/server/src`.

### 3.1 Supervised mode fix for Codex

**Status:** checked on 2026-12-31 with Codex 0.180.0. No fix needed.

Codex 0.149.0 [retired `untrusted`](https://github.com/openai/codex/pull/39630) as a config and command line
setting, which now stops Codex with an error. Dum-E sends it per thread and turn
(`orchestration-v2/Adapters/CodexAdapter.ts`), which Codex still accepts. Run directly against
`codex app-server`, not through Dum-E, a new thread and a resumed one started and asked.

Keep it. The `on-request` replacement in Codex's docs asks less: with the read-only sandbox, `ls` ran without
asking.

**Watch for:** Codex now calls `untrusted` internal, so it could be removed. Check that Supervised still starts
and asks after each Codex upgrade.

### 3.2 Deny list and enforcement panel

**Problem:** new threads default to Full access, where Claude, Codex and OpenCode normally act without
asking Dum-E.

**What it does:** blocks a short list in every mode: force push, pushing to protected branches, destroying
infrastructure, reading credential files, and editing agent rules or hooks. A panel shows what is really
enforced for each agent, and says "not enforced" where that is true.

**How to build it:** keep one list outside the worktree and translate it in each adapter.

- **Claude:** deny rules plus an SDK `PreToolUse` callback. Both apply in Full access. `canUseTool` is not
  enough, because it never sees calls that a rule or mode already approved.
- **Codex:** a rules file outside the project, for commands. These held in Full access in our test. Blocking
  file reads makes Codex refuse Full access, so promise that part only below it.
- **OpenCode:** deny rules placed last. Custom subagents use their own permissions, so cover them too.
- **Antigravity:** decline when its request reaches Dum-E, plus its own deny rules.

**Tested on 2026-12-31:** one blocked command held in Full access for Claude 2.1.352, Codex 0.147.0 and
OpenCode 2.0.28, including from a subagent. The agents were run directly, not through Dum-E. Antigravity is
untested because it is not installed.

**Watch for:** text rules miss variants, such as `git -C . push`. This prevents accidents, not a hijacked
agent, so the separate VM is still needed. Only deny or ask. Automatic approval would break the rule in
[provider internals](docs/internals/03_providers.md) against faking permission modes.

**Done when:** a harmless forbidden command is blocked for each agent in each mode offered, including from
a subagent, or the panel says it is not enforced.

### 3.3 Run limits and Stop everything

**What it does:** caps time, turns, tokens and agents running at once. Reaching a cap stops the run and
records why. One button and one `dume` command stop all turns, pause schedules, workflows and queued
messages, and block new starts until released.

**How to build it:** check limits where turns are already gated, starting with
`orchestration-v2/RuntimePolicy.ts` and `DispatchModeLimit.ts`. Reuse `thread.stop`. Share limits with the
quota gates in 3.4 instead of adding a second system. Never fall back to a paid API key by itself.

**Watch for:** tokens are counted per turn, so a run can go past its cap. A process the agent detached may
keep running after a stop. Dum-E cannot see spending by a script that uses its own API key.

**Done when:** Stop everything works from web, desktop and a remote client, and still holds after a server
restart.

### 3.4 Usage-limit recovery and quota gates

**Problem:** when a workflow's agent hits a usage limit, the run pauses until a person resumes it.
Auto-resume covers ordinary threads only. Found by reading the code, so reproduce it first.

**What it does:** waits for the reset and continues the same thread, and checks quota before each task.

**How to build it:**

- `workflows/WorkflowAgentThreads.ts` already detects the limit. Pass the reset time along with it.
- In `workflows/workflowAgent.ts`, add a durable wait, then continue the thread. Cap the number of waits.
- Make `orchestration-v2/UsageLimitRecoveryWorker.ts` skip threads a workflow owns, so only one of them
  resumes a thread.
- Return `usageLimited` and the reset time from `agent.try`, so a workflow can choose another model.
- Stop starting tasks at 10 points of weekly quota used that night, 70% of the week, or 80% of the
  5-hour window. Treat an old or unreadable reading as 100%.

**Until then:** use `agent.try`, read `dume usage limits` in a `step`, `sleep` until the reset, then
continue the returned thread. Keep `autoResumeLimitedThreads` off while doing this.

**Watch for:** a step's time limit counts from its first turn, so waiting time must not count. A run
sleeping inside `within` keeps its place in the pool and can block other tasks.

**Done when:** a run that hits a limit finishes without help, including after a server restart.

### 3.5 Worktree ports

**What it does:** gives each worktree a stable port, so parallel tasks do not clash.

**How to build it:** add a port variable beside `DUME_WORKTREE_PATH` in `packages/shared/src/projectScripts.ts`,
and pass it to agents too.

**Watch for:** ports do not separate databases or `.env` files.

**Done when:** two worktrees of one project run their dev servers at the same time.

### 3.6 Secret scan and commit links

**What it does:** scans changes for secrets before Dum-E pushes, and stops on a match. Optionally adds a
commit line with the thread ID, agent and model, so you can go from a commit to its conversation.

**How to build it:** add both to `git/GitManager.ts`, beside the existing check for local Git hooks. Keep the
full link in the local database.

**Watch for:** never put prompt text in a commit, because the repo is public. Pushes from the agent's own
shell skip this, so turn on GitHub push protection as well.

**Done when:** a test key is caught before a pull request opens, and a commit opens its thread.

### 3.7 Overnight build, check and review loop

**What it does:** takes approved tasks one at a time and leaves tested work on a branch other than `main`.

**How to build it:** one file, `~/.dume/workflows/overnight.ts`.

1. **Queue:** store each task's approved text, checks, dependencies and limits. Labelled GitHub issues can
   feed it through `issues.list`. `issues.opened` misses labels added later.
2. **Build:** one worktree per task. The agent returns `done`, `blocked` or `tests_look_wrong`, with the
   commit, a summary and open questions. Start with one task at a time, and three at most.
3. **Check:** a `step` runs the checks in a separate clean worktree, with protected tests, CI files and
   agent instructions restored from the base. The agent's own "done" is never the result.
4. **Review:** a different model reports problems with file, line and how to reproduce them. It does not
   edit code.
5. **Fix:** the original thread gets the failures. Allow two rounds, then park the task. Stop sooner if
   the same check fails twice or the diff does not change.
6. **Combine:** one task at a time, preview with `git merge-tree`, merge into `overnight/<date>`, and run
   the checks again. Use one merge commit per task, so any task can be dropped.

**Watch for:** worktrees do not separate ports, databases or `.env` files. Give each task its own.
3.5 covers ports.

**Done when:** a night of two or three low-risk tasks survives a restart, a failed check and an unanswered
question, and nothing reaches `main` without a person.

### 3.8 Evening planning and morning report

**What it does:** turns a rough idea into approved tasks, then reports what happened.

**Evening:** a thread with a small skill asks five to ten questions and writes a one-page spec, non-goals
and small tasks with checks. Run setup and every check once on the unchanged code before approval, because
a broken environment wastes the night. Approve through `ask`.

**Morning:** a `step` builds the report from stored results and Git. A model may write the short summary,
but never the counts or statuses. It answers: what is ready, what failed, what needs a decision, what it
used, and what to review first. Attach a screenshot or recording for interface work.

**Later:** a report page in the web app, and the same summary through Telegram.

**Done when:** you can decide what to merge from the report without opening every thread.

### 3.9 Decision log

**What it does:** keeps a lasting record of approvals, denials, automatic approvals, mode changes, limits
reached and stops, with the exact action, the rule, the thread, and who or what decided. Exports as JSONL.

**How to build it:** a separate table that thread deletion and step cleanup leave alone. Existing events are
pruned after about a day, and approvals do not store who approved. Remove known secret values before saving.
The morning report in 3.8 reads from it.

**Watch for:** it records only what reaches Dum-E, so most Full access calls will be missing. Say so in the
screen. Decide how long to keep entries.

**Done when:** you can answer "who allowed this, and when" after its thread is deleted.

### 3.10 Telegram remote control

**What it does:** lets you start tasks, check and steer overnight runs, and answer agents from your phone. The
server asks Telegram for new messages, so nothing needs a public address.

Build it in three parts. Each one is useful alone:

| Part | What you get                                             | Needs    | Build and test |
| ---- | -------------------------------------------------------- | -------- | -------------- |
| A    | Setup, settings, alerts, answers, `/status` and stopping | 3.3, 3.7 | 1-2 hours      |
| B    | Starting tasks from a message                            | 3.7      | 1-2 hours      |
| C    | Steering runs and opening pull requests                  | 3.6, 3.7 | 45-90 min      |

**Starting a task:** send `project: idea`. The bot replies with the project, agent and permission mode, and
three buttons:

- **Start now:** a new thread in its own worktree.
- **Plan first:** the agent sends a short plan. You choose Build it, Change it or Cancel.
- **Tonight:** adds it to the overnight queue. Add its checks and approve it in the evening (3.8).

**Checking a run:** `/status` shows each task's state, open questions and the quota used.

**Steering:** answer, stop one task or everything, retry, skip, send new instructions, continue a parked task,
and open a pull request. It never merges.

**Settings, on web and desktop:**

| Setting          | Choices                               | Starts as                 |
| ---------------- | ------------------------------------- | ------------------------- |
| Alert level      | Only when stuck, Balanced, Everything | Balanced                  |
| Quiet hours      | On or off, start, end, time zone      | 11 pm to 7 am, local time |
| Projects allowed | Any of your projects                  | None                      |
| Screenshots      | On or off for each project            | Off                       |
| Connection       | Bot token, test message, disconnect   | Not connected             |

| Event                       | Only when stuck | Balanced       | Everything |
| --------------------------- | --------------- | -------------- | ---------- |
| An agent needs an answer    | Alert           | Alert          | Alert      |
| The whole run stopped early | Alert           | Alert          | Alert      |
| A task you started finished | -               | Alert          | Alert      |
| Morning summary             | -               | Silent message | Alert      |
| Task finished or parked     | -               | In the summary | Alert      |
| Quota is running low        | -               | In the summary | Alert      |

Nothing is sent during quiet hours. The affected task is parked, the run moves on, and open questions come
first when quiet hours end. `/status` still works at any time.

**Limits:**

- One Telegram account, in a private chat. Ignore everyone else.
- Send words, not code: questions, plans, summaries, check results and counts of changed files. Remove known
  secrets first.
- The exception is a permission request. Show the exact command with known secrets removed, and offer only
  **Allow once** or **Deny**. If the command is too long to show in full, answer it in the app.
- It cannot turn on Full access, change settings, edit the deny list or merge.

**How to build it:**

- Add a server service that calls the same services as the app: `orchestration-v2/ThreadLaunchService.ts`,
  `ThreadManagementService.ts` and `RuntimeRequestService.ts`, and the workflow and pull request services.
- Do not reuse the agents' `dume_pending_request` tool for permission requests. It refuses them on purpose.
- Subscribe to `milestones/MilestoneHub.ts`. `thread.needs_input` carries only a request ID, so look up the
  question before sending it.
- Use buttons and simple commands. Do not have a model interpret each message, because it costs usage and can
  misread you.
- Put a short one-use ID in each button, because Telegram allows 64 bytes. Reject expired and repeated taps.
- Keep the bot token in secret storage. Record every Telegram action in the decision log (3.9).
- Run the bot on the machine that stays on. Reach other machines through linked environments. Only one server
  can read a bot's messages at a time.

**Watch for:**

- Bot chats are not end-to-end encrypted, and filtering cannot catch every secret or quoted line of code.
- Anyone with your unlocked phone can start agents. Disconnecting in the app must work at once.
- Telegram holds messages while the server is off. Ask again before acting on an old one.
- Milestones keep recent events in memory only, so look for open questions again after a restart.
- Skip alerts while you are active in Dum-E. Silence is never approval.
- Offer Plan first only for agents that produce plan cards (3.11).

**Done when:** with no client open, you can start a planned task, answer a question and open its pull request
from a phone, and a message from another account does nothing.

**Later:** voice messages, group chats and creating projects.

### 3.11 Plan mode in the web app

**What it does:** a "plan first" switch in the composer, then **Implement**, optionally in a new thread or
with another model. In one vendor study, people approved 97% of permission prompts but rejected 39% of
plans, so plans are where attention pays off.

**How to build it:** the server already accepts plan mode and `sourcePlanRef`. `useComposerSend.ts` always
sends the default mode, so connect it, and add Implement to `ProposedPlanCard.tsx`. Add a command palette
entry and a keybinding.

**Watch for:** show it only for agents that produce plan cards. Check whether each agent really blocks edits
while planning, and label it "requested" where it does not.

**Done when:** you can plan with one model and build with another without copying text.

### 3.12 Cost per thread and project

**What it does:** shows estimated cost beside the thread's context meter, with totals by project.

**How to build it:** model and tokens are already stored for each turn, and a pricing table exists.
Calculate it on the server.

**Watch for:** label it an estimate. It is not what a subscription bills.

### 3.13 Approved rules and personal settings

**What it does:** learns your preferences one rule at a time, with your approval. Research found that
automatic memory often does not help coding agents.

**How to build it:**

- After a run, suggest one short rule with a link to the correction that caused it. Accept, edit, limit to
  one project, or reject it through `ask`.
- Save accepted rules in files agents already read, such as `AGENTS.md`. Add a screen later.
- Keep a small settings file beside the workflow:
  - per project: checks, protected files and work never allowed overnight
  - per role: which model plans, builds and reviews, with a fallback
  - for you: quiet hours, quota to keep, and which decisions agents may assume

**Watch for:** rules pile up. Set a size limit, and prefer a test or lint rule where one can enforce it.
Overnight agents must not edit their own rules. Changing instructions Dum-E sends to models needs evals.

### 3.14 More task sources

- **GitHub Issues:** approved tasks by label. Works today through `issues.list`, so 3.7 uses it first.
- **Markdown or Obsidian folder:** a `step` reads quick ideas from a folder. They still need approval.
- **Sentry:** turns real errors into proposed fixes through workflow webhooks. Sentry needs an address it can
  reach and an answer within one second. Decide on opening one separately, because access is Tailscale only.

### 3.15 Compare attempts

**What it does:** shows several attempts at one task side by side, with checks passed, size of the change,
time and cost. Keep one and archive the rest. You choose, not a model.

**How to build it:** sending one prompt to several models already works. Put the comparison logic in
`packages/client-runtime`, and send summaries instead of full diffs so it stays fast on remote connections.

**Watch for:** each attempt multiplies the cost, and evidence that people value this is thin.

### 3.16 Overlap warnings

**What it does:** warns when two active worktrees would conflict, before you try to merge them.

**How to build it:** run a read-only `git merge-tree` when a turn ends, for active worktrees only.

**Watch for:** uncommitted edits need a temporary snapshot. Warn, do not block.

### 3.17 Attention board

**What it does:** shows threads, workflow runs, pull requests and parked tasks in one view, with what needs
you first.

**How to build it:** put the sorting logic in `packages/client-runtime` and the view in `apps/web`, so
desktop gets it too. Work out each status from existing data. Do not store a separate board status.

**Watch for:** it could become a second sidebar. Build it only if the morning report is not enough. It must
stay fast over remote connections.

### Safety rules for every overnight run

- Run on a separate Linux VM, not the Mac. Limit it to model services, package registries and GitHub, and
  block it from other Tailscale machines.
- Choose a permission mode explicitly. New threads default to Full access.
- Have the deny list (3.2), run limits and Stop everything (3.3) working first.
- Keep cloud, production and personal secrets off the VM. Use a GitHub token for one repository and protect
  `main`.
- Freeze the approved text of each task, because an issue can change after it is approved.
- Start with two hours per task, eight hours per night and two fix rounds.
- Record why each task stopped, and keep parked work.
- Do not run it on Dum-E itself at first.

### Later, when there is a need

- **MCP tool allow list** at the gateway, once third-party servers are in use.
- **Approvals that expire**, such as "for this thread" or "for 15 minutes".
- **Pull request event modes:** wake the agent, keep as context, or ignore, set separately for CI, people,
  conflicts and review bots. This extends the existing watcher.
- **Usage-limit card:** wait for the reset or switch model, after 3.4.
- **Review findings with a status:** open, fixed, or dismissed with a reason, after 3.7.
- **Warning when a secret is pasted** into the composer, reusing the patterns from 3.6.
- **Merge checklist, project setup recipe,** and testing a worktree in the main checkout.

### Still to decide

- Which Linux VM can stay on overnight.
- Claude subscription or API key. Anthropic's terms do not clearly cover a personal app that uses the
  Agent SDK.
- Which project goes first. It needs good tests and no production access.
- How much weekly quota to keep for daytime work.

### Not doing

Agents that chat with each other, agents that invent their own work, a second pull request feedback
router, automatic memory, and more than three tasks at once.

A Capy-style "Captain" agent that manages other agents, cloud machines, automatic pull request approval,
deleting worktrees by count, team roles and single sign-on, and compliance certification.

## 4. Rust server

**Status:** on hold. Do not start it until asked.

**Scope:** a smaller Rust server that covers only the behaviour we use. It is not a line-by-line port.
It includes the server, CLI, background service and provider adapters. The web app stays TypeScript
and the desktop app stays on Electron.

**Approach:** build it beside the TypeScript server, speaking the same WebSocket protocol, and switch
once it covers daily use. Do not run a half-Rust, half-Node server: both would write to one database
that relies on single-transaction commits. It starts with a clean schema and no data migration.

### First slice

The existing web app, one Codex thread, and saved history that survives a restart.

Continue only if the slice:

- [ ] stays under 100 MB of memory with 10 threads open
- [ ] starts in under 200 ms
- [ ] works with the web app unchanged

If it misses any of these, stop, stay on TypeScript, and reduce the current server's memory instead.

### Baseline

TypeScript server, measured on 2026-12-30 on a 16 GB Mac. One `--quick` run of
`scripts/metrics/server/server-metrics.ts` per scenario, so treat small differences as noise.

| Scenario           | Server memory |
| ------------------ | ------------- |
| At rest            | 371 MB        |
| 10 threads open    | 412 MB        |
| 20 threads working | 426 MB        |
| Highest peak seen  | 721 MB        |

Time until ready: 1.5 s.

Estimates, not measurements:

- Rust should save about 300 MB. Agent processes (117-236 MB each for `claude`) and Electron do not shrink.
- A full port would be 330k-480k lines of Rust. The smaller scope targets 100k-150k.

### Still to decide

- Which features to keep. Candidates to drop: peer, HTML render, MCP apps, the server-side browser and
  WSL support. Workflows, scheduled tasks and milestones stay because section 3 needs them.
- Rust libraries, and whether Rust or TypeScript owns the protocol definitions.
- Provider order after Codex, and how to run Claude without its JavaScript SDK.
- The test for switching over.

## Later

- Move suitable native desktop helpers to Rust while keeping Electron.
