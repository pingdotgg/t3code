# Dum-E roadmap

What we want to do next, in order. Each item gets its own detailed plan when we start it.

## 1. Rename to Dum-E (next)

Rename the app, CLI, background service, packages, data folder, GitHub repo and local folder.
Detailed plan: [rename to Dum-E](docs/superpowers/plans/2026-12-30-rename-to-dum-e.md).

## 2. Branding

Replace the placeholder icon and wordmark from the rename with a real logo and brand details.
Restore the macOS 26 icon catalog (`Assets.car`), which needs Icon Composer and Xcode.

## 3. Overnight work and orchestration

**Status:** planned, not started.

**Goal:** approve a short list of tasks in the evening and wake up to checked, reviewable changes.
Expect several small changes per night, or a rough first version of a new app, not a finished product.

**Already built, so do not rebuild:** durable workflows, scheduled tasks and webhooks, delegation to
other models, worktrees, linked machines, usage limits, keep-awake, restart recovery, and pull request
watching that wakes the agent.

**Depends on:** workflows, scheduled tasks and milestones. They stay while this section is planned.

Build in this order. Prototype in `~/.dume/workflows/` first, and change the app only where a workflow
file is not enough. Server paths below are relative to `apps/server/src`.

| #   | Feature                                | Workflow file only? | Size              |
| --- | -------------------------------------- | ------------------- | ----------------- |
| 3.1 | Usage-limit recovery and quota gates   | Partial workaround  | Medium            |
| 3.2 | Overnight build, check and review loop | Yes                 | Medium            |
| 3.3 | Telegram alerts and replies            | Rough version       | Medium            |
| 3.4 | Evening planning and morning report    | Yes, page later     | Small then medium |
| 3.5 | Attention board                        | No                  | Medium            |
| 3.6 | Approved rules                         | Yes, screen later   | Small then medium |
| 3.7 | More task sources                      | Partial             | Small to medium   |

### 3.1 Usage-limit recovery and quota gates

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

### 3.2 Overnight build, check and review loop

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

**Watch for:** worktrees do not separate ports, databases or `.env` files. Give each task its own;
4.7 covers ports.

**Done when:** a night of two or three low-risk tasks survives a restart, a failed check and an unanswered
question, and nothing reaches `main` without a person.

### 3.3 Telegram alerts and replies

**What it does:** tells you when something needs you or a run ends, and lets you answer from your phone.
The server asks Telegram for new messages, so nothing needs a public address.

**How to build it:**

- Add a server service that subscribes to `milestones/MilestoneHub.ts` and sends `thread.needs_input`,
  `workflow.needs_input`, `workflow.run_paused` and `workflow.run_ended`.
- Route replies through the services behind `dume thread send` and `dume workflow signal`.
- `thread.needs_input` carries only a request ID, so look up the question before sending it.
- Accept one Telegram user ID. Put a short one-use ID in each button (64-byte limit).
- Keep the bot token in secret storage. Stay quiet while the user is active in Dum-E.
- Add settings, a test message and a way to turn it off, on web and desktop.

**Watch for:** Telegram can read bot messages, so send titles and links, not code or secrets. The hub keeps
recent events in memory only, so look for open questions again after a restart. Silence is never approval.

**Done when:** a question asked with no client open can be answered from a phone and the run continues.

### 3.4 Evening planning and morning report

**What it does:** turns a rough idea into approved tasks, then reports what happened.

**Evening:** a thread with a small skill asks five to ten questions and writes a one-page spec, non-goals
and small tasks with checks. Run setup and every check once on the unchanged code before approval, because
a broken environment wastes the night. Approve through `ask`.

**Morning:** a `step` builds the report from stored results and Git. A model may write the short summary,
but never the counts or statuses. It answers: what is ready, what failed, what needs a decision, what it
used, and what to review first. Attach a screenshot or recording for interface work.

**Later:** a report page in the web app, and the same summary through Telegram.

**Done when:** you can decide what to merge from the report without opening every thread.

### 3.5 Attention board

**What it does:** shows threads, workflow runs, pull requests and parked tasks in one view, with what needs
you first.

**How to build it:** put the sorting logic in `packages/client-runtime` and the view in `apps/web`, so
desktop gets it too. Work out each status from existing data. Do not store a separate board status.

**Watch for:** it could become a second sidebar. Build it only if the morning report is not enough. It must
stay fast over remote connections.

### 3.6 Approved rules and personal settings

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

### 3.7 More task sources

- **GitHub Issues:** approved tasks by label. Works today through `issues.list`, so 3.2 uses it first.
- **Markdown or Obsidian folder:** a `step` reads quick ideas from a folder. They still need approval.
- **Sentry:** turns real errors into proposed fixes through workflow webhooks. Sentry needs an address it can
  reach and an answer within one second. Decide on opening one separately, because access is Tailscale only.

### Safety rules for every overnight run

- Run on a separate Linux VM, not the Mac. Limit it to model services, package registries and GitHub, and
  block it from other Tailscale machines.
- Choose a permission mode explicitly. New threads default to Full access.
- Have the deny list (4.1), run limits and Stop everything (4.2) working first.
- Keep cloud, production and personal secrets off the VM. Use a GitHub token for one repository and protect
  `main`.
- Freeze the approved text of each task, because an issue can change after it is approved.
- Start with two hours per task, eight hours per night and two fix rounds.
- Record why each task stopped, and keep parked work.
- Do not run it on Dum-E itself at first.

### Still to decide

- Which Linux VM can stay on overnight.
- Claude subscription or API key. Anthropic's terms do not clearly cover a personal app that uses the
  Agent SDK.
- Which project goes first. It needs good tests and no production access.
- How much weekly quota to keep for daytime work.

### Not doing

Agents that chat with each other, agents that invent their own work, a second pull request feedback
router, automatic memory, and more than three tasks at once.

## 4. Agent controls and Capy-style features

**Status:** planned, not started.

**Goal:** be able to limit, stop and explain every agent, then add the few features worth taking from
[Capy](https://capy.ai) and similar apps.

**Already built, so do not rebuild:** permission modes, managed policy, checkpoints and revert, secret
storage, the MCP gateway, forks and side chats, subagents, one prompt to several models, inline diff
comments, review guides, and pull request watching.

**Order with section 3:** 4.1, 4.2 and the ports in 4.7 come before 3.2 runs unattended. 4.3 and 4.5 go
with 3.2 and 3.4. 4.4 can be done at any time. The rest waits for the first good nights.

| #   | Feature                                | Kind       | Size              |
| --- | -------------------------------------- | ---------- | ----------------- |
| 4.1 | Deny list and enforcement panel        | Governance | Medium            |
| 4.2 | Run limits and Stop everything         | Governance | Medium            |
| 4.3 | Decision log                           | Governance | Small to medium   |
| 4.4 | Plan mode in the web app               | Capy-style | Small to medium   |
| 4.5 | Secret scan and commit links           | Governance | Small             |
| 4.6 | Compare attempts                       | Capy-style | Medium            |
| 4.7 | Worktree ports, then overlap warnings  | Capy-style | Small then medium |
| 4.8 | Cost per thread and project            | Both       | Small to medium   |

### Do now, no code

- Change the default permission mode from Full access to Auto. OpenCode has no Auto and asks instead.
- Move API keys out of project folders and their parent folders.
- Set a spending cap at every provider that offers one, and protect `main` on GitHub.

### Fix first

Supervised mode sends Codex `approvalPolicy: "untrusted"` (`orchestration-v2/Adapters/CodexAdapter.ts`).
Codex's docs say that value is no longer supported and can stop Codex starting. Not reproduced. Fix it
before the next Codex upgrade.

### 4.1 Deny list and enforcement panel

**Problem:** new threads default to Full access, where Claude, Codex and OpenCode normally act without
asking Dum-E.

**What it does:** blocks a short list in every mode: force push, pushing to protected branches, destroying
infrastructure, reading credential files, and editing agent rules or hooks. A panel shows what is really
enforced for each agent, and says "not enforced" where that is true.

**How to build it:** keep one list outside the worktree and translate it in each adapter.

- **Claude:** deny rules plus an SDK `PreToolUse` callback. Both apply in Full access. `canUseTool` is not
  enough, because it never sees calls that a rule or mode already approved.
- **Codex:** promise the full list only below Full access. Blocking file reads makes Codex refuse Full
  access. Its docs do not say whether command rules hold there.
- **OpenCode:** deny rules placed last. Custom subagents use their own permissions, so cover them too.
- **Antigravity:** decline when its request reaches Dum-E, plus its own deny rules.

**Watch for:** text rules miss variants, such as `git -C . push`. This prevents accidents, not a hijacked
agent, so the separate VM is still needed. Only deny or ask. Automatic approval would break the rule in
[provider internals](docs/internals/03_providers.md) against faking permission modes.

**Done when:** a harmless forbidden command is blocked for each agent in each mode offered, including from
a subagent, or the panel says it is not enforced.

### 4.2 Run limits and Stop everything

**What it does:** caps time, turns, tokens and agents running at once. Reaching a cap stops the run and
records why. One button and one `dume` command stop all turns, pause schedules, workflows and queued
messages, and block new starts until released.

**How to build it:** check limits where turns are already gated, starting with
`orchestration-v2/RuntimePolicy.ts` and `DispatchModeLimit.ts`. Reuse `thread.stop`. Share limits with the
quota gates in 3.1 instead of adding a second system. Never fall back to a paid API key by itself.

**Watch for:** tokens are counted per turn, so a run can go past its cap. A process the agent detached may
keep running after a stop. Dum-E cannot see spending by a script that uses its own API key.

**Done when:** Stop everything works from web, desktop and a remote client, and still holds after a server
restart.

### 4.3 Decision log

**What it does:** keeps a lasting record of approvals, denials, automatic approvals, mode changes, limits
reached and stops, with the exact action, the rule, the thread, and who or what decided. Exports as JSONL.

**How to build it:** a separate table that thread deletion and step cleanup leave alone. Existing events are
pruned after about a day, and approvals do not store who approved. Remove known secret values before saving.
The morning report in 3.4 reads from it.

**Watch for:** it records only what reaches Dum-E, so most Full access calls will be missing. Say so in the
screen. Decide how long to keep entries.

**Done when:** you can answer "who allowed this, and when" after its thread is deleted.

### 4.4 Plan mode in the web app

**What it does:** a "plan first" switch in the composer, then **Implement**, optionally in a new thread or
with another model. In one vendor study, people approved 97% of permission prompts but rejected 39% of
plans, so plans are where attention pays off.

**How to build it:** the server already accepts plan mode and `sourcePlanRef`. `useComposerSend.ts` always
sends the default mode, so connect it, and add Implement to `ProposedPlanCard.tsx`. Add a command palette
entry and a keybinding.

**Watch for:** show it only for agents that produce plan cards. Check whether each agent really blocks edits
while planning, and label it "requested" where it does not.

**Done when:** you can plan with one model and build with another without copying text.

### 4.5 Secret scan and commit links

**What it does:** scans changes for secrets before Dum-E pushes, and stops on a match. Optionally adds a
commit line with the thread ID, agent and model, so you can go from a commit to its conversation.

**How to build it:** add both to `git/GitManager.ts`, beside the existing check for local Git hooks. Keep the
full link in the local database.

**Watch for:** never put prompt text in a commit, because the repo is public. Pushes from the agent's own
shell skip this, so turn on GitHub push protection as well.

**Done when:** a test key is caught before a pull request opens, and a commit opens its thread.

### 4.6 Compare attempts

**What it does:** shows several attempts at one task side by side, with checks passed, size of the change,
time and cost. Keep one and archive the rest. You choose, not a model.

**How to build it:** sending one prompt to several models already works. Put the comparison logic in
`packages/client-runtime`, and send summaries instead of full diffs so it stays fast on remote connections.

**Watch for:** each attempt multiplies the cost, and evidence that people value this is thin.

### 4.7 Worktree ports, then overlap warnings

**What it does:** gives each worktree a stable port. Later, warns when two active worktrees would conflict.

**How to build it:** add a port variable beside `DUME_WORKTREE_PATH` in `packages/shared/src/projectScripts.ts`,
and pass it to agents too. For overlaps, run a read-only `git merge-tree` when a turn ends, for active
worktrees only.

**Watch for:** ports do not separate databases or `.env` files. Uncommitted edits need a temporary snapshot.
Warn, do not block.

### 4.8 Cost per thread and project

**What it does:** shows estimated cost beside the thread's context meter, with totals by project.

**How to build it:** model and tokens are already stored for each turn, and a pricing table exists.
Calculate it on the server.

**Watch for:** label it an estimate. It is not what a subscription bills.

### Later, when there is a need

- **MCP tool allow list** at the gateway, once third-party servers are in use.
- **Approvals that expire**, such as "for this thread" or "for 15 minutes".
- **Pull request event modes:** wake the agent, keep as context, or ignore, set separately for CI, people,
  conflicts and review bots. This extends the existing watcher.
- **Usage-limit card:** wait for the reset or switch model, after 3.1.
- **Review findings with a status:** open, fixed, or dismissed with a reason, after 3.2.
- **Warning when a secret is pasted** into the composer, reusing the patterns from 4.5.
- **Merge checklist, project setup recipe,** and testing a worktree in the main checkout.

### Not doing

A Capy-style "Captain" agent that manages other agents, cloud machines, automatic pull request approval,
deleting worktrees by count, team roles and single sign-on, and compliance certification.

## 5. Rust server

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
