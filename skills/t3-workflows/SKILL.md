---
name: t3-workflows
description: Author, edit, run, and debug durable T3 Code workflows (`~/.t3/workflows/*.ts`). Use when asked to build or change a multi-step T3 Code automation tying together agent threads, code steps, schedules, webhooks, issue/PR trackers, or human approvals, or to inspect, resume, signal, or cancel workflow runs.
---

# T3 Code workflows

A workflow is a TypeScript function the T3 Code server runs durably on Effect v4 (`effect/workflow`). Every step's result is stored, so restarts replay to where the run left off and a failing step pauses the run instead of losing it. Runs can sleep for days, wait on signals or pull requests, ask a person a question, and launch agents in ordinary threads.

Use a workflow for multi-stage work that must not be lost or repeated (triage → fix → verify, nightly reports, webhook reactions). For a single prompt on a timer, use a scheduled task instead.

## Quick start

Workflows are a Labs feature, off by default. If `t3 workflow` says workflows are off, ask the user to turn them on in Settings → Labs → Workflows; do not edit their settings yourself.

Put a `.ts` file in `~/.t3/workflows/` (the `workflows` folder of T3 home, or the path in `T3CODE_WORKFLOWS`). Once workflows are on, the server watches the folder and reloads files automatically—nothing to restart. A file name with a space or other unusual character (`fix issue.ts`) is skipped with a warning in the server log: use letters, digits, `-`, `_` and `.`. Files run with Node's type stripping, so only erasable TypeScript works: no `enum`, `namespace` or parameter properties.

Workflow files import nothing from T3 or Effect. `T3`, `Effect`, `Schema`, `Option`, `Duration`, and `Schedule` are injected as globals. Never `import` from `effect` (that loads a second runtime copy the engine cannot run). Node built-ins (`node:fs`, `node:crypto`) can be imported normally.

```ts
const { workflow, agent, ask, stop, title, every, Tick } = T3;

workflow(
  "dependency-report",
  { version: 1, payload: Tick, triggers: [every("1 day")] },
  Effect.fn(function* (tick) {
    yield* title(`Dependencies ${tick.scheduledAt.slice(0, 10)}`);

    const audit = yield* agent("audit", {
      project: "/home/me/app", // the project's folder, or its id
      brief: "List this repository's outdated dependencies. Do not change any file.",
      returns: Schema.Struct({
        outdated: Schema.Array(Schema.Struct({ name: Schema.String, latest: Schema.String })),
      }),
    });
    if (audit.value.outdated.length === 0) return yield* stop("nothing is outdated");

    const answer = yield* ask("approve-upgrade", {
      title: `Upgrade ${audit.value.outdated.length} dependencies?`,
      choices: ["upgrade", "skip"],
      data: audit.value,
      timeout: "2 days",
    });
    if (Option.isNone(answer) || answer.value.choice === "skip") {
      return yield* stop("not approved");
    }

    yield* agent("upgrade", {
      thread: audit.thread,
      brief: "Upgrade the dependencies you listed, run the tests, and say what changed.",
    });
  }),
);
```

### What `T3` holds

Only `T3`, `Effect`, `Schema`, `Option`, `Duration` and `Schedule` are globals. Everything below is a
property of `T3`: take what you use at the top of the file, as the quick start does
(`const { workflow, step, daily } = T3;`), or write `T3.step(…)` in full. A bare `daily(…)` or
`step(…)` without that line is a `ReferenceError`.

- **Definitions & body**: `workflow`, `step`, `agent`, `ask`, `wait`, `sleep`, `title`, `stop`, `skip`, `invoke`, `within`
- **Inside `step` / `onEnd` only**: `store`, `signal`, `signalAll`, `start`, `runs`, `cancel`, `threads`
- **Trackers & hosts**: `issues`, `pullRequests` (triggers, step calls, and `pullRequests.wait` in the body)
- **Triggers**: `every`, `daily`, `webhook`
- **Schemas**: `Tick`, `WebhookRequest`, `Issue`, `IssueDetail`, `PullRequest`, `PullRequestStanding`, `ThreadUsage`

### Effect v4 `Schema` cheatsheet

```ts
Schema.String;
Schema.Number;
Schema.Boolean;
Schema.Void;
Schema.Null;
Schema.Struct({ name: Schema.String, count: Schema.optional(Schema.Number) });
Schema.Array(Schema.String);
Schema.Literals(["open", "closed"]);
Schema.NullOr(Schema.String);
Schema.Record(Schema.String, Schema.Number); // two arguments, not an object
```

## Defining a workflow

`workflow(name, options, body)` registers a workflow and returns a handle you can pass to `invoke`, `start`, `runs`, or `signal`. Each `(name, version)` pair must be unique across all files.

| Option        | Required | Meaning                                                                                                                                                                                     |
| ------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`     | Yes      | Integer version. Raise it whenever the body changes (see rules below).                                                                                                                      |
| `payload`     | Yes      | `Schema` of the run's input.                                                                                                                                                                |
| `returns`     | No       | `Schema` of the body's return value. If omitted, any JSON value (or `undefined`) is accepted.                                                                                               |
| `triggers`    | No       | Array of triggers that start runs automatically.                                                                                                                                            |
| `resumeAfter` | No       | Durations to wait before auto-resuming a paused run. Defaults to `["5 minutes", "20 minutes", "80 minutes"]`. The server checks about every 15 seconds, so shorter waits act as 15 seconds. |
| `asks`        | No       | The kinds of question it asks, each with a label: `{ feature: "Feature wanted?" }`. An `ask` names one as its `kind`; a question of a kind not listed here shows under Other.               |
| `concurrency` | No       | At most this many runs of the workflow at once; later ones queue (see Pools and limits).                                                                                                    |
| `onEnd`       | No       | `(payload, { id, outcome, reason }) => Effect`: cleanup hook run once when the run ends.                                                                                                    |

The body is `Effect.fn(function* (payload, run) { … })`, where `run.id` is the run's id and `run.home` the server's home: keep files a run writes for itself there, not beside the workflows folder, which `T3CODE_WORKFLOWS` can put anywhere. Use `yield*` on every primitive.

### Cleanup with `onEnd`

`onEnd` runs once when a run completes, stops, is skipped, or is cancelled—not when it pauses. It runs with step services (`store`, `signal`, `issues`, etc.), receives `(payload, { id, outcome, reason })`, and cannot see local variables from the body. Name external resources after `run.id`, and make `onEnd` safe if the run was cancelled before acquiring anything.

```ts
const { workflow, step, agent, Issue } = T3;

workflow(
  "fix",
  {
    version: 1,
    payload: Issue,
    onEnd: (issue, end) => exec("machines.sh", ["delete", `fix-${end.id}`]),
  },
  Effect.fn(function* (issue, run) {
    const environment = yield* step(
      "machine",
      { returns: Schema.String },
      exec("machines.sh", ["create-and-link", `fix-${run.id}`]),
    );
    yield* agent("fix", { environment, project: "/home/user/app", brief: issue.title });
  }),
);
```

(`exec` above is your own Effect helper, not part of `T3`.) On normal end, `onEnd` retries 3 times before pausing at the `onEnd` step; on cancel, it waits for any in-flight step to finish, then tries up to 5 times, 5 minutes, 20 minutes, 80 minutes and 5 hours apart. The workflow version stays required until one try succeeds; after the last failed try the `onEnd` step stays `failed` on the run and nothing retries it, so make cleanup something a person can redo by hand.

## Body primitives

Call these directly in the workflow body with `yield*`. Every named primitive stores its result under `name`, which must be unique across all primitives in the run (an `ask("fix", …)` and `agent("fix", …)` collide).

| Call                                                           | Behavior                                                                                                                                                                                                                                                                                            | Returns                                                                                           |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `step(name, { returns, retry? }, effect)`                      | Runs code once per run and journals the result. Failure pauses the run.                                                                                                                                                                                                                             | `A`                                                                                               |
| `step.try(name, { returns, retry? }, effect)`                  | Same as `step`, but returns failure as data instead of pausing.                                                                                                                                                                                                                                     | `{ outcome: "done", value }` or `{ outcome: "failed", reason }`                                   |
| `agent(name, { brief, project? \| thread?, returns?, … })`     | Runs an agent in a thread. Failure pauses the run for a person.                                                                                                                                                                                                                                     | `{ value, thread }` (`value` matches `returns`, or last reply string)                             |
| `agent.try(name, { brief, project? \| thread?, returns?, … })` | Same as `agent`, but returns failure as data instead of pausing.                                                                                                                                                                                                                                    | `{ outcome: "done", value, thread }` or `{ outcome: "failed", reason, thread? }`                  |
| `ask(name, { title, choices, kind?, data?, timeout? })`        | Puts a multiple-choice question to a person. `kind` is one of the workflow's `asks`, which people filter their questions by.                                                                                                                                                                        | `Option<{ choice, reason? }>` (`None` on timeout)                                                 |
| `wait(name, { returns, timeout?, channel? })`                  | Sleeps until signalled by `{ runId, wait }` or `{ workflow, channel }`.                                                                                                                                                                                                                             | `Option<A>` (`None` on timeout)                                                                   |
| `pullRequests.wait(name, pr, { until, timeout? })`             | Sleeps until PR checks settle, or the PR merges or closes.                                                                                                                                                                                                                                          | `Option<PullRequestStanding>` (`None` on timeout)                                                 |
| `sleep(name, duration)`                                        | Durable sleep across restarts (e.g. `"1 hour"`, `"2 days"`).                                                                                                                                                                                                                                        | `void`                                                                                            |
| `invoke(name, workflow, payload, { key? })`                    | Runs another workflow as a child run and waits for it to end.                                                                                                                                                                                                                                       | `{ outcome: "completed", value }` or `{ outcome: "stopped" \| "skipped" \| "cancelled", reason }` |
| `title(text)`                                                  | Sets the run's display title in lists (cut to 200 characters). Takes no step name.                                                                                                                                                                                                                  | `void`                                                                                            |
| `tags(["pr", "backlog"])`                                      | Tags the run, replacing earlier tags, for `t3 workflow list --tag` and `runs({ tag })`. Takes no step name.                                                                                                                                                                                         | `void`                                                                                            |
| `subject(issue)`                                               | Names the one thing the run is about, replacing an earlier subject: an `Issue` or `PullRequest` row (with its `projectId` and `host`), `{ threadId }`, or a web address; not a project. Lists link it; `runs({ subject })` and `t3 workflow list --subject` find the run by it. Takes no step name. | `void`                                                                                            |
| `stop(reason)`                                                 | Ends the run on purpose as `stopped` (not a failure). Body only: inside a `step` it fails the step and pauses the run, and so does `skip`.                                                                                                                                                          | `never`                                                                                           |
| `skip(reason)`                                                 | Ends the run as `skipped`, which run lists leave out unless asked (`runs()` includes them).                                                                                                                                                                                                         | `never`                                                                                           |

- **Retries and failures:** A `step` runs once by default. For idempotent work, pass `retry: { times: 3, schedule: Schedule.exponential("2 seconds") }`. Nothing in the body can catch a failed `step` or `agent` because the engine pauses the run—use `step.try` or `agent.try` whenever the workflow should branch on failure.
- **Timeouts are checked about every 15 seconds:** a `wait` or `ask` timeout can end up to 15 seconds late, and a signal that arrives before the check still wins.
- **`Option` results:** `wait`, `ask` and `pullRequests.wait` always give an `Option`, with or without a `timeout`. Check `Option.isNone(result)` first, then read `result.value`. Never put the `Option` itself into a string or a return value.
- **Concurrency:** Run steps or agents in parallel with `Effect.all([agent("a", …), agent("b", …)], { concurrency: 2 })`.
- **Strict options:** Every call refuses an option it does not take, naming the ones it does, since workflow files are not type-checked. So does `every` under a minute and a `daily` time it cannot read.

## Agents (`agent` and `agent.try`)

| Option            | Applies to | Meaning                                                                                                                                             |
| ----------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `brief`           | All        | Full task instructions. The agent sees only this brief and its project.                                                                             |
| `project`         | New thread | Project id (from `t3_project_list`) or absolute folder path.                                                                                        |
| `thread`          | Continue   | `thread` returned by an earlier `agent` step. Continues it as it started, so the New thread options are refused alongside it.                       |
| `returns`         | All        | Optional `Schema`. Completes only when the agent submits valid data (up to 2 correction prompts).                                                   |
| `model`           | New thread | `{ instanceId, model, options? }`; `options` is `[{ id, value }]` (e.g. `[{ id: "reasoningEffort", value: "high" }]`). Defaults to project default. |
| `workspace`       | New thread | `{ type: "root" }` (default) or `{ type: "worktree", baseRef: "origin/main", startFromOrigin: true }`.                                              |
| `runtimeMode`     | New thread | `"full-access" \| "auto" \| "auto-accept-edits" \| "approval-required"` (waits on thread approvals). Project default if omitted.                    |
| `interactionMode` | New thread | `"default" \| "plan"`.                                                                                                                              |
| `title`           | New thread | Thread title. Defaults to `<workflow>: <step>`.                                                                                                     |
| `environment`     | New thread | Linked environment id (`t3 environment list`). Folder paths not yet registered there are registered automatically.                                  |
| `issue`           | Local only | `Issue` or `{ project, url }`. Links the thread to that issue (not applied in linked environments).                                                 |
| `timeout`         | All        | Time limit for each attempt (e.g. `"2 hours"`); an automatic retry or a resume starts a new one. Past it, the turn is stopped and the step fails.   |
| `quiet`           | All        | Idle grace period (e.g. `"45 minutes"`) for agents that wait across turns before submitting `returns`.                                              |

- **Worktrees:** Use a `worktree` workspace whenever two agents can edit the same repo at once (concurrent runs or parallel `agent` calls).
- **Waiting across turns (`quiet`):** If an agent watches PR checks or background work and ends its turn while waiting to be woken, set `quiet: "45 minutes"` and tell it in `brief` to end waiting turns without submitting. The step prompts for the result only after the thread has been idle for `quiet`. Without `quiet`, it prompts as soon as a turn ends without output. Always set a `timeout` alongside `quiet`.
- **Retries and pauses:** If a turn dies (crashes or is cut off), `agent` automatically tries once more (on a fresh thread, or the same thread if continuing `thread`). An agent that finishes its turn without valid `returns` is asked to correct it twice in the same thread, and then gives up without starting the job again. A timeout or manual stop does not auto-retry. A run paused by an agent that ran and gave up or timed out waits for a person—`resumeAfter` does not auto-resume it (`t3 workflow resume` starts a fresh attempt). An agent that could not be started at all (no project at that folder, linked environment unreachable) pauses like a failed `step` and resumes on its own; `agent.try` returns that failure as data instead.
- **Fallback with `agent.try`:**

```ts
Effect.fn(function* () {
  let fix = yield* agent.try("fix", { project, brief, returns: Fix, timeout: "2 hours" });
  if (fix.outcome === "failed") {
    fix = yield* agent.try("fix-again", { project, brief, returns: Fix, model: stronger });
  }
  if (fix.outcome === "failed") return yield* stop(`no fix: ${fix.reason}`);
});
```

- **Linked environments:** The run stays on this server; only the thread runs remotely, bounded by the link's paired access. For a machine per run, create and link it in a `step` (`t3 auth pairing create --json` on the remote, `t3 environment link <url> --pairing-code <code> --access <access>` here), return its id, and delete it in `onEnd`.
- **Usage:** `threads.usage(thread)`, inside a `step` or `onEnd`, gives what an agent's thread has used so far: its tokens; `costUsd`, what they cost at the Usage page's rates, null unless every turn reported all its tokens and every token has a rate; `pricedUsd`, what the tokens with a rate cost, an estimate and not a floor (a long-context tier can overprice a long turn); and `unpricedTokens`, those with no rate or reported with no model. Both costs are at list price, or the settings' override where one names the reported model (the settings' model mappings aren't followed here, as the Usage page follows them); at list price they can be up to 2× what a provider charges off-peak. A turn is priced by the model its agent reports; for an agent with no model option, that is the model it acknowledged when last switched. A server's first read, and the first for a model the price table doesn't list, wait up to about 20 seconds for the table to download, even when only the token counts are wanted. Show a null `costUsd` as unknown, never as $0. Journal it, as `step("usage", { returns: ThreadUsage }, threads.usage(work.thread))`. A thread in a linked environment is read there, priced at that server's rates, when that server reports usage to a link; an older one fails, which counts as unknown.

## Other workflows

Define caller and callee in the same file and keep the callee in a variable so its payload and return type flow through:

```ts
const { workflow, invoke, stop } = T3;

const review = workflow("review", { version: 1, payload: Change, returns: Verdict }, reviewBody);

workflow(
  "fix",
  { version: 1, payload: Issue },
  Effect.fn(function* (issue) {
    const ended = yield* invoke("review", review, { branch: `fix/${issue.key}` });
    if (ended.outcome !== "completed") {
      return yield* stop(`review ${ended.outcome}: ${ended.reason}`);
    }
    return ended.value; // Verdict
  }),
);
```

| Call                                                                               | Where            | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invoke(name, workflow, payload, { key? })`                                        | Body             | Starts a child run and waits for it (including while it is paused). Listed and resumed independently; cancelling the parent cancels the child. Pass the definition `workflow(…)` returned, not its name. `key` names the child run; one already started under that key by something else is refused.                                                                                                                                                            |
| `start(workflow, payload, { key, subject? })`                                      | `step` / `onEnd` | Fire-and-forget. Returns `{ runId }`. Same `key` returns the same run. Use for fan-out. `subject` is what a new run is about, as `subject(…)` takes it.                                                                                                                                                                                                                                                                                                         |
| `runs({ workflow?, status?, keyPrefix?, kind?, tag?, subject?, limit?, before? })` | `step` / `onEnd` | Lists up to `limit` matching runs (1–500, default 500; skipped runs included), newest first; for the next page pass the last run's `id` as `before`, until a page comes back shorter than `limit`: `{ id, workflow, key, title, status, detail, tags, subject, startedAt, endedAt }`. `workflow` is a definition or its name; `tag` is one of the run's `tags`; `subject` takes what `subject(…)` does; `kind` matches runs with an open question of that kind. |
| `cancel(runId, reason)`                                                            | `step` / `onEnd` | Cancels another run (stops agents, withdraws questions, cancels invoked children, runs `onEnd`). Cannot cancel self—use `stop`.                                                                                                                                                                                                                                                                                                                                 |

To find the runs about an issue or pull request, give them a `subject` and use `runs({ subject: issue })`. When matching on keys instead, end them with a separator (e.g. `issue/412/`), so `runs({ workflow: fix, keyPrefix: "issue/412/" })` does not match `issue/4120`.

## Pools and limits

`within(pool, { limit }, body)` runs `body` (one call, or an `Effect.gen` of several) holding one of `limit` places in the named pool, and returns what `body` returns. A pool is shared by every run of every workflow on the server. When all places are taken, the call waits in arrival order and its run shows as queued (`waiting`, detail `queue <pool>`). The place is given back when `body` ends or fails, and when the run ends, is cancelled or pauses. A cancel gives it back at once, before `body` has stopped: a command `body` started can still be running when the next call goes in. A resumed run goes ahead of the queue and takes back every place it held, in every pool, all at once; until they are all free it holds none and shows as queued.

`limit: 1` is a lock. When calls on one pool name ask for different limits, a call goes in only while the pool holds fewer than its own limit and fewer than the smallest limit of those already inside, and nobody who asked later goes in ahead of it. So a `limit: 1` call always runs alone, but it waits for whoever is inside, two `limit: 2` calls included. Prefer one limit per pool name.

A run holds several places in one pool only by calling `within` side by side (`Effect.all` over several `within` calls). Never call `within` for a pool from inside that same pool, or for the workflow's own name when it has a `concurrency`: the run could wait for itself, so it pauses with an error instead. A run that `invoke`s another while holding a place the other needs is not caught and waits forever; keep `invoke` outside such a `within`. Step and wait names starting with `@pool:` are reserved for the queue steps (`@pool:<pool>`, then `@pool:<pool>#2` for a second call in the same run) and pause the run if you use one. A queue step cannot be signalled: `signal` to it is refused.

`concurrency: N` in the workflow's options does the same for whole runs: its runs, across versions, share a pool named after the workflow, and each keeps its place until it ends, `onEnd` included.

```ts
const { workflow, within, agent, step } = T3;

workflow(
  "release",
  { version: 1, payload: Schema.Struct({ branch: Schema.String }), concurrency: 8 },
  Effect.fn(function* (payload) {
    const built = yield* within(
      "builders",
      { limit: 2 },
      agent("build", { project: "/home/me/app", brief: `Build ${payload.branch}.` }),
    );
    yield* within(
      "deploy",
      { limit: 1 },
      step("deploy", { returns: Schema.Void }, deploy(built.value)),
    );
  }),
);
```

(`deploy` is your own Effect helper.)

A paused or cancelled run gives its place back at once, so anything of it still finishing, such as the other calls of an `Effect.all` inside the `within`, can overlap with the next holder.

## Store and signals

`store` holds durable key-value state shared across all workflows on the server (cursors, switches, counters, queues). Call `store`, `signal`, and `signalAll` **only inside `step` or `onEnd`**—never directly in the body.

| Call                                       | Behavior                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store.entry(key, Schema)`                 | Handle for one key: `.get` (`Option<A>`), `.set(value)`, `.delete`.                                                                                                                                                                                                                                                                                               |
| `entry.update((current) => next)`          | Atomic read-modify-write; `current` is `Option<A>`. Return `undefined` to delete. Returns `Option<A>`.                                                                                                                                                                                                                                                            |
| `store.entries(prefix, Schema)`            | Every `{ key, value }` starting with `prefix`, in key order. Fails if any matching row does not fit `Schema`.                                                                                                                                                                                                                                                     |
| `store.transaction(effect)`                | Runs all store reads and writes in `effect` atomically (all or nothing).                                                                                                                                                                                                                                                                                          |
| `signal(address, value, { id?, ttl? })`    | Wakes one `wait` at `{ runId, wait }` or `{ workflow, channel }`. Buffered until a wait opens or `ttl` (default 7 days) expires. Returns `"delivered" \| "buffered"`. `"buffered"` checks neither the address nor the shape: a wrong workflow or wait name, or a run that has ended, also buffers. A value that does not fit an open wait fails the sending step. |
| `signalAll({ channel, workflow? }, value)` | Wakes every run currently waiting on `channel` (one workflow or all). Returns count woken. Buffers nothing.                                                                                                                                                                                                                                                       |

```ts
const { step, store, Issue } = T3;
const seen = store.entry("issues/seen", Schema.String);

Effect.fn(function* () {
  const fresh = yield* step(
    "fetch",
    { returns: Schema.Array(Issue) },
    Effect.gen(function* () {
      const since = yield* seen.get;
      const batch = yield* fetchIssuesAfter(Option.getOrUndefined(since));
      if (batch[0]) yield* seen.set(batch[0].createdAt);
      return batch;
    }),
  );
});
```

- **Shared gate pattern (`signalAll`):** Because `signalAll` keeps nothing for late arrivals, check the switch in a `step`, then while it is on call `wait` with `{ channel: "main-green", timeout: "10 minutes", returns: Schema.Null }` and re-check in a loop. Number step names per iteration (`switch/1`, `released/1`, `switch/2`, `released/2`). Whoever clears the switch calls `signalAll({ channel: "main-green" }, null)`.
- **Transactions:** Use `entry.update` or `store.transaction` whenever a write depends on a read, or when a step might fail after writing.
- **CLI access:** Inspect or flip keys with `t3 workflow store list [prefix]`, `store set <key> '<json>'`, and `store delete <key>`.

## Issues and pull requests

Reads and writes the project's configured tracker (GitHub, GitLab, Linear, etc.) and git host using the project's credentials. Pass an issue/PR object from a trigger or `list`, or `{ project, url }` (useful when an agent returns a URL).

| Call                                                                          | Where            | Returns                                                                |
| ----------------------------------------------------------------------------- | ---------------- | ---------------------------------------------------------------------- |
| `issues.list({ project, state?, labels?, query?, assignee?, sort?, limit? })` | `step` / `onEnd` | `Issue[]` (`state` defaults to `"open"`)                               |
| `issues.read(issue)`                                                          | `step` / `onEnd` | `IssueDetail` (body, comments, valid `states`)                         |
| `issues.comment(issue, body)`                                                 | `step` / `onEnd` | `void`                                                                 |
| `issues.setState(issue, name)`                                                | `step` / `onEnd` | `void` (`name` from `issues.read(issue).states`)                       |
| `issues.create({ project, title, body?, labels?, assignees? })`               | `step` / `onEnd` | `{ key, displayKey, url }`                                             |
| `pullRequests.list({ project, state?, query?, limit? })`                      | `step` / `onEnd` | `PullRequest[]` (`state` defaults to `"open"`)                         |
| `pullRequests.read(pr)`                                                       | `step` / `onEnd` | State, checks, reviews, mergeability                                   |
| `pullRequests.comment(pr, body)`                                              | `step` / `onEnd` | `void`                                                                 |
| `pullRequests.act(pr, action, { mergeMethod? })`                              | `step` / `onEnd` | `void` (`merge`, `close`, `ready`, `update-branch`, etc.)              |
| `pullRequests.wait(name, pr, { until, timeout? })`                            | **Body**         | `Option<PullRequestStanding>` (`{ state, checks, mergeability, url }`) |

Keep one comment or mutation per `step` so a retry does not post twice.

```ts
const { workflow, title, agent, step, issues, Issue } = T3;

workflow(
  "triage",
  { version: 1, payload: Issue, triggers: [issues.opened({ project: "/home/me/app" })] },
  Effect.fn(function* (issue) {
    yield* title(`${issue.displayKey} ${issue.title}`);
    const found = yield* agent("reproduce", {
      project: "/home/me/app",
      issue,
      brief: `Reproduce this on main. Change nothing.\n\n${issue.url}`,
      returns: Schema.Struct({ reproduced: Schema.Boolean, summary: Schema.String }),
    });
    yield* step("report", { returns: Schema.Void }, issues.comment(issue, found.value.summary));
  }),
);
```

`pullRequests.wait` polls about once a minute. `until` is `"checks"` (no checks still pending), `"merged"`, or `"closed"`. Merging or closing ends any wait, so always check `state` before `checks` (`"passing" | "failing" | "pending" | "none"`):

```ts
Effect.fn(function* () {
  const at = yield* pullRequests.wait(
    "checks",
    { project, url },
    { until: "checks", timeout: "2 hours" },
  );
  if (Option.isNone(at) || at.value.state !== "open" || at.value.checks !== "passing") {
    return yield* stop("not ready to merge");
  }
  yield* step("merge", { returns: Schema.Void }, pullRequests.act({ project, url }, "merge"));
});
```

## Triggers

A workflow's `payload` schema must match what its `triggers` emit.

| Trigger                                          | Payload          | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `every("1 hour")`                                | `Tick`           | `{ scheduledAt }`. Minimum 1 minute. The first run comes one interval after the file loads, not at load. Downtime collapses into one run, not one per missed interval.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `daily("09:00", { weekdays?: [1, 2, 3, 4, 5] })` | `Tick`           | Server local time; `0` is Sunday. Missed by more than 10 minutes is skipped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `webhook("name", { key? })`                      | `WebhookRequest` | `{ method, headers, query, body }` (lowercase header names, text `query`/`body`). Set `payload: WebhookRequest`, taken from `T3`; never write its shape out yourself. Read the workflow definition for trigger names. Use `t3 workflow hooks` to get paths for sender setup. Each path includes its hook’s secret. A retry that repeats a delivery header (`X-GitHub-Delivery`, `Idempotency-Key`, `webhook-id`, and the Gitea, GitLab and Linear ones) starts no second run; for other senders, `key: (r) => …` names the run from the request. Bodies over 1 MiB are refused. |
| `issues.opened({ project, labels?, query? })`    | `Issue`          | Polls ~once a minute. Only issues opened after the workflow first loaded. Issue must carry all `labels`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `pullRequests.opened({ project, query? })`       | `PullRequest`    | Polls ~once a minute. Only pull requests opened after the workflow first loaded.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

Filter unwanted deliveries in the body with `skip("not a push to main")` so they stay out of run lists. Verify webhook signatures inside a `step`.

Start any workflow manually with `t3 workflow start <name> --input '<json>' --key <key>`. A `key` identifies one run of that workflow across all versions.

## Rules you must not break

1. **The body is replayed from the top.** After every wait or restart, the body runs again and completed primitives return their stored values. Put all side effects, I/O, clock reads, randomness, and `store`/API reads inside `step` or `agent`. Code between calls must be deterministic given `payload` and earlier results.
2. **Names are journal keys.** Every named primitive (`step`, `agent`, `ask`, `wait`, `sleep`, `invoke`, `pullRequests.wait`) must have a unique name within the run, across all kinds. Loops need distinct names (``step(`check-${i}`, …)``). Never name a body step `"onEnd"` (reserved for cleanup). `invoke("x", …)` also takes `x/start`, `title(…)` takes `title/0`, `title/1`, …, `tags(…)` takes `tags/0`, `tags/1`, …, and `subject(…)` takes `subject/0`, `subject/1`, ….
3. **Bump `version` when changing a live workflow.** Do not reorder, rename, or change the stored schema of steps in a version that still has unfinished runs. Register the updated body under a higher `version` and keep the old version in the file until its runs finish. Runs started by the CLI, a trigger or a webhook use the highest version; `start` and `invoke` run the version of the definition you pass them, so point callers at the new definition when you bump. Keys still deduplicate across versions.
4. **Never import `effect`, and take every `T3` name you use.** The globals are `T3`, `Effect`, `Schema`, `Option`, `Duration` and `Schedule`; `step`, `daily`, `WebhookRequest` and the rest come from `const { … } = T3;` at the top of the file, and one left out of that line is a `ReferenceError`. Shared helpers go in a subfolder (dotfiles and folders are ignored by the loader). Write them as ES modules (`.mjs`, or `.js` and `.ts` with `import` or `export`), imported statically at the top of the file: an edit to one reloads the files that import it. The loader tracks only the imports a file makes as it loads, so an edit to a helper imported dynamically inside a step reloads nothing. Node keeps a CommonJS helper (`.cjs`) in `require.cache`, which the loader clears for the workflow file alone, so an edit to one needs a server restart. A server pointed at one file by `T3CODE_WORKFLOWS` watches only that file's folder, so there a helper's edit waits for the next change in that folder, such as to the file.
5. **Payloads and step results must fit their `Schema`.** Everything journaled is serialized as JSON; a value that fails encoding fails the step.
6. **Steps can run more than once.** A crash mid-step, a retry, or a manual resume re-runs the step. Make external side effects idempotent (derive idempotency keys from `payload` or `run.id`, keep one comment/post per step, wrap dependent store writes in `store.transaction`).

## Files, reloading, and CLI

If an edited file fails to load, its last good version keeps running and the server logs `A workflow definitions file was not loaded` with the reason. A change that defines the same `(name, version)` twice or removes a version with unfinished runs is rejected. The Workflows page shows these errors, and its Definitions view validates files on save.

```sh
t3 workflow start <name> --input '<json>' --key <key>
t3 workflow list [--status paused] [--tag <tag>] [--subject <url or id>]
t3 workflow show <run> [--json]
t3 workflow resume <run>
t3 workflow cancel <run> [--reason '<why>']
t3 workflow questions [--kind <kind>]
t3 workflow signal '{"choice":"upgrade"}' --run <run> --wait approve-upgrade
t3 workflow signal '<json>' --workflow <name> --channel <channel>
t3 workflow hooks
t3 workflow store list [prefix]
t3 workflow store set <key> '<json>'
t3 workflow store delete <key>
```

- **Run states:** `running`, `waiting` (agent, signal, question, PR wait, or sleep), `paused` (step failed), `completed`, `stopped`, `skipped`, `cancelled`.
- **Resuming:** Check the failing step and error with `show`, fix the cause, then `resume` (only the failed step re-runs). A paused run also resumes by itself on `resumeAfter` (default 5, 20, 80 minutes), unless it paused because its agent gave up.
- **Retired runs:** A run whose version was removed shows `"retired": true` in `show --json` and cannot continue until that version is restored.
- **Stuck agents:** An agent step's thread is an ordinary thread—open it to inspect or steer the agent. The step finishes as soon as the agent submits its result.
