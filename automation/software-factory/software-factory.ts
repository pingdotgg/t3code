// The Software Factory: a HUB problem-report Work item becomes a fix on main and a patch release.
// Settings are store keys and secrets come from the hosting server; see README.md beside this file.
// oxlint-disable effecttsgo/global-error-in-effect-failure, effecttsgo/global-error-in-effect-catch -- a failed step keeps only its message; nothing catches by type.
import * as NodeURL from "node:url";

import { fixBrief, releaseBrief, reproduceBrief } from "./lib/briefs.ts";
import {
  handToLead,
  isProblemReport,
  latestPublishedTag,
  markDone,
  mergePullRequest,
  openProblemReports,
  pickVersion,
  pullRequestFiles,
  readItem,
  releaseBusy,
  shippableMain,
  tandemTelemetry,
  postStepComment,
} from "./lib/factory.ts";
import { fetchTag, gh, usesGithubApp, webhookSecret } from "./lib/host.ts";
import { SIGNATURE_HEADER, verifySignature } from "./lib/signature.ts";
import { eventSkipReason, parseWorkEvent, PROJECT_KEY } from "./lib/work.ts";

const {
  workflow,
  step,
  agent,
  ask,
  wait,
  sleep,
  title,
  stop,
  skip,
  subject,
  within,
  store,
  start,
  pullRequests,
  webhook,
  every,
  WebhookRequest,
  Tick,
} = T3;

const PRODUCTION = "https://trusphere.trulyfreehome.com";
const TOKEN_CLI = NodeURL.fileURLToPath(new URL("./lib/gh-token.ts", import.meta.url));

const Mode = Schema.Literals(["live", "rehearsal"]);
const ReleaseMode = Schema.Literals(["ask", "auto", "off"]);
const ModelSelection = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({ id: Schema.String, value: Schema.Union([Schema.String, Schema.Boolean]) }),
    ),
  ),
});
const modeEntry = store.entry("factory/mode", Mode);
const trusphereEntry = store.entry("factory/trusphere", Schema.String);
const projectEntry = store.entry("factory/project", Schema.String);
const modelEntry = store.entry("factory/model", ModelSelection);
const releaseModeEntry = store.entry("factory/release-mode", ReleaseMode);
const frozenEntry = store.entry("factory/main-frozen", Schema.Boolean);

const Config = Schema.Struct({
  mode: Mode,
  base: Schema.String,
  project: Schema.String,
  model: Schema.NullOr(ModelSelection),
});

const readConfig = Effect.gen(function* () {
  const project = yield* projectEntry.get;
  if (Option.isNone(project) || project.value.trim() === "") {
    return yield* Effect.fail(
      new Error("Set store key factory/project to the t3code project's folder or id, then resume."),
    );
  }
  return {
    mode: Option.getOrElse(yield* modeEntry.get, () => "rehearsal" as const),
    base: Option.getOrElse(yield* trusphereEntry.get, () => PRODUCTION),
    project: project.value,
    model: Option.getOrNull(yield* modelEntry.get),
  };
});

const trusphereBase = Effect.map(
  trusphereEntry.get,
  Option.getOrElse(() => PRODUCTION),
);

/** A promise from lib/ as an Effect; failures keep only their message (never a secret). */
const io = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new Error(cause instanceof Error ? cause.message : String(cause)),
  });

const ItemFacts = Schema.Struct({
  title: Schema.String,
  url: Schema.String,
  description: Schema.String,
  isProblemReport: Schema.Boolean,
  reports: Schema.Array(Schema.Struct({ reportId: Schema.String, file: Schema.String })),
});
const Reproduced = Schema.Struct({
  reproduced: Schema.Boolean,
  summary: Schema.String,
  testPath: Schema.optional(Schema.String),
  testCommit: Schema.optional(Schema.String),
});
const Fixed = Schema.Struct({
  outcome: Schema.Literals(["pr", "needs-person"]),
  mainPrUrl: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
});
const Released = Schema.Struct({
  version: Schema.String,
  published: Schema.Boolean,
  gateResults: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      conclusion: Schema.String,
      url: Schema.optional(Schema.String),
    }),
  ),
  reason: Schema.optional(Schema.String),
});
const Handed = Schema.Struct({ assigned: Schema.Boolean, stateName: Schema.NullOr(Schema.String) });
const Shippable = Schema.Union([
  Schema.Struct({ ready: Schema.Literal(true), sha: Schema.String }),
  Schema.Struct({ ready: Schema.Literal(false), reason: Schema.String }),
]);
const Access = Schema.Struct({ tokenCommand: Schema.NullOr(Schema.String) });

const FACTORY_AGENTS = "factory-agents";

// Every 6 hours for 30 days.
const SHIPPABLE_CHECKS = 120;

export const softwareFactory = workflow(
  "software-factory",
  {
    version: 1,
    payload: Schema.Struct({ itemKey: Schema.String }),
    asks: { release: "Publish a factory patch release?", help: "Factory needs a person" },
  },
  Effect.fn(function* ({ itemKey }, run) {
    yield* title(`Factory ${itemKey}`);
    const config = yield* step("config", { returns: Config }, readConfig);
    const model = config.model === null ? {} : { model: config.model };

    /** The step's one comment on the item, posted once however often the step runs. */
    const comment = (name: string, headline: string, lines: ReadonlyArray<string> = []) =>
      step(
        `comment/${name}`,
        {
          returns: Schema.String,
          retry: { times: 3, schedule: Schedule.exponential("10 seconds") },
        },
        io(() =>
          postStepComment({
            base: config.base,
            itemKey,
            step: name,
            headline,
            lines,
            idempotencyKey: `${run.id}:${name}`,
          }),
        ),
      );
    const handOver = step(
      "hand-to-lead",
      { returns: Handed },
      io(() => handToLead(config.base, itemKey)),
    );
    /** Says why on the item, hands it to the project lead and ends the run. */
    const giveUp = Effect.fn("giveUp")(function* (reason: string) {
      yield* comment("failed", `failed: ${reason}`);
      yield* handOver;
      return yield* stop(reason);
    });

    const facts = yield* step(
      "read",
      { returns: ItemFacts },
      io(() => readItem(config.base, itemKey)),
    );
    if (!facts.isProblemReport) {
      return yield* skip(`${itemKey} is not a ${PROJECT_KEY} problem report`);
    }
    if (facts.url !== "") yield* subject(facts.url);
    yield* comment("received", "received", [
      `${facts.reports.length} report(s) attached. Mode: ${config.mode}.`,
    ]);

    const telemetry = yield* step.try(
      "telemetry",
      { returns: Schema.Array(Schema.Unknown) },
      io(() =>
        tandemTelemetry(
          config.base,
          facts.reports.map((report) => report.reportId),
        ),
      ),
    );
    const tag = yield* step(
      "release-tag",
      { returns: Schema.String },
      io(async () => {
        const latest = await latestPublishedTag();
        // A folder project gets the tag locally so the worktree can start from it.
        if (config.project.startsWith("/")) await fetchTag(config.project, latest);
        return latest;
      }),
    );
    const access = yield* step(
      "github-access",
      { returns: Access },
      Effect.sync(() => ({
        tokenCommand: usesGithubApp()
          ? `ELECTRON_RUN_AS_NODE=1 '${process.execPath}' '${TOKEN_CLI}'`
          : null,
      })),
    );

    const problem = {
      itemKey,
      title: facts.title,
      url: facts.url,
      description: facts.description,
      reports: facts.reports,
      telemetry: telemetry.outcome === "done" ? telemetry.value : null,
    };
    // One factory agent works at a time; a job waiting on checks or a cleared main holds nothing.
    const reproduced = yield* within(
      FACTORY_AGENTS,
      { limit: 1 },
      agent.try("reproduce", {
        project: config.project,
        workspace: { type: "worktree", baseRef: tag },
        title: `Factory ${itemKey}: reproduce`,
        brief: reproduceBrief({ ...problem, tag }),
        returns: Reproduced,
        timeout: "3 hours",
        ...model,
      }),
    );
    if (reproduced.outcome === "failed") return yield* giveUp(`reproduce: ${reproduced.reason}`);
    if (!reproduced.value.reproduced) {
      yield* comment("not-reproduced", "could not reproduce", [reproduced.value.summary]);
      yield* handOver;
      return yield* stop("could not reproduce");
    }
    yield* comment("reproduced", "reproduced with a failing test", [
      reproduced.value.summary,
      ...(reproduced.value.testPath ? [`Test: ${reproduced.value.testPath}`] : []),
      ...(reproduced.value.testCommit ? [`Commit: ${reproduced.value.testCommit}`] : []),
    ]);

    const rehearsal = config.mode === "rehearsal";
    const fixed = yield* within(
      FACTORY_AGENTS,
      { limit: 1 },
      agent.try("fix", {
        thread: reproduced.thread,
        brief: fixBrief({ itemKey, rehearsal, github: access }),
        returns: Fixed,
        timeout: "4 hours",
        quiet: "45 minutes",
      }),
    );
    if (fixed.outcome === "failed") return yield* giveUp(`fix: ${fixed.reason}`);
    const prUrl = fixed.value.mainPrUrl;
    if (fixed.value.outcome !== "pr" || prUrl === undefined) {
      return yield* giveUp(
        `needs a person: ${fixed.value.reason ?? "the fix agent gave no reason"}`,
      );
    }
    const files = yield* step(
      "pr-files",
      { returns: Schema.Array(Schema.String) },
      io(() => pullRequestFiles(prUrl)),
    );
    if (files.some((file) => file.startsWith(".github/workflows/"))) {
      return yield* giveUp("the fix changes .github/workflows, which the factory may not ship");
    }
    yield* comment("pr", "pull request opened", [prUrl]);

    if (rehearsal) {
      const plan = yield* step(
        "rehearsal-plan",
        {
          returns: Schema.Struct({
            busy: Schema.Array(Schema.String),
            version: Schema.String,
            from: Schema.String,
            sha: Schema.String,
          }),
        },
        io(async () => {
          const busy = await releaseBusy();
          const pinned = await gh([
            "api",
            "repos/Truly-Free-Inc/t3code/actions/variables/FACTORY_SHIPPABLE_MAIN_SHA",
            "--jq",
            ".value",
          ]).catch(() => "");
          const sha = /^[0-9a-f]{40}$/.test(pinned.trim())
            ? pinned.trim()
            : (
                await gh(["api", "repos/Truly-Free-Inc/t3code/commits/main", "--jq", ".sha"])
              ).trim();
          return { busy, sha, ...(await pickVersion(sha)) };
        }),
      );
      yield* comment("rehearsal", `rehearsal: would release v${plan.version}`, [
        "The pull request stays a draft and is not merged.",
        `Would release v${plan.version} from ${plan.sha.slice(0, 12)} once main is cleared, gated on the update path from ${plan.from}.`,
        plan.busy.length === 0
          ? "No other release is under way."
          : `Would wait for: ${plan.busy.join("; ")}.`,
      ]);
      return yield* stop("rehearsal: stopped before merge and release");
    }

    const checks = yield* pullRequests.wait(
      "main-checks",
      { project: config.project, url: prUrl },
      {
        until: "checks",
        timeout: "6 hours",
      },
    );
    if (Option.isNone(checks)) return yield* giveUp("checks did not settle within 6 hours");
    if (checks.value.state === "closed") return yield* giveUp("the pull request was closed");
    if (checks.value.state === "open" && checks.value.checks !== "passing") {
      return yield* giveUp(`checks are ${checks.value.checks}`);
    }

    // A freeze holds merges to main; whoever lifts it signals channel main-unfrozen.
    for (let round = 1; ; round++) {
      const frozen = yield* step(
        `freeze/${round}`,
        { returns: Schema.Boolean },
        Effect.map(
          frozenEntry.get,
          Option.getOrElse(() => false),
        ),
      );
      if (!frozen) break;
      yield* wait(`unfrozen/${round}`, {
        channel: "main-unfrozen",
        timeout: "1 hour",
        returns: Schema.Null,
      });
    }
    const mergeSha = yield* step(
      "merge",
      { returns: Schema.String },
      io(() => mergePullRequest(prUrl)),
    );
    yield* comment("merged", `merged ${mergeSha}`);

    // Releases ship from main only, once the release coordinators pin a cleared commit.
    let shippable: typeof Shippable.Type = { ready: false, reason: "not checked" };
    for (let check = 1; check <= SHIPPABLE_CHECKS; check++) {
      shippable = yield* step(
        `shippable/${check}`,
        { returns: Shippable },
        io(() => shippableMain(mergeSha)),
      );
      if (shippable.ready) break;
      if (check === 1)
        yield* comment("awaiting-shippable-main", "awaiting shippable main", [shippable.reason]);
      if (check < SHIPPABLE_CHECKS) yield* sleep(`shippable-sleep/${check}`, "6 hours");
    }
    if (!shippable.ready) {
      return yield* giveUp(
        `main was not cleared as shippable within 30 days (${shippable.reason})`,
      );
    }
    const releaseSha = shippable.sha;

    yield* within(
      "hub-release",
      { limit: 1 },
      Effect.gen(function* () {
        for (let round = 1; ; round++) {
          const busy = yield* step(
            `busy/${round}`,
            { returns: Schema.Array(Schema.String) },
            io(releaseBusy),
          );
          if (busy.length === 0) break;
          yield* sleep(`busy-sleep/${round}`, "15 minutes");
        }
        const picked = yield* step(
          "version",
          { returns: Schema.Struct({ version: Schema.String, from: Schema.String }) },
          io(() => pickVersion(releaseSha)),
        );
        const releaseMode = yield* step(
          "release-mode",
          { returns: ReleaseMode },
          Effect.map(
            releaseModeEntry.get,
            Option.getOrElse(() => "ask" as const),
          ),
        );
        if (releaseMode === "off") {
          yield* comment(
            "release-off",
            `merged; releases are off, v${picked.version} not released`,
          );
          return yield* stop("factory/release-mode is off");
        }
        if (releaseMode === "ask") {
          const answer = yield* ask("publish", {
            kind: "release",
            title: `Publish The Hub v${picked.version} for ${itemKey}?`,
            choices: ["Publish", "Hold"],
            data: {
              itemKey,
              version: picked.version,
              sha: releaseSha,
              from: picked.from,
              pullRequest: prUrl,
            },
            links: [
              { label: "Pull request", url: prUrl },
              ...(facts.url ? [{ label: itemKey, url: facts.url }] : []),
            ],
            timeout: "7 days",
          });
          if (Option.isNone(answer) || answer.value.choice !== "Publish") {
            yield* comment("release-held", `merged; release v${picked.version} held`);
            return yield* stop("release not approved");
          }
        }
        const released = yield* agent.try("release", {
          project: config.project,
          workspace: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
          title: `Factory ${itemKey}: release v${picked.version}`,
          brief: releaseBrief({
            itemKey,
            prUrl,
            sha: releaseSha,
            version: picked.version,
            fromTag: picked.from,
            github: access,
          }),
          returns: Released,
          timeout: "10 hours",
          quiet: "45 minutes",
          ...model,
        });
        if (released.outcome === "failed" || !released.value.published) {
          const reason =
            released.outcome === "failed"
              ? released.reason
              : (released.value.reason ??
                released.value.gateResults
                  .map((gate) => `${gate.name}: ${gate.conclusion}`)
                  .join(", "));
          yield* comment("release-failed", `release failed: ${reason}`);
          yield* handOver;
          return yield* stop(`release failed: ${reason}`);
        }
        yield* comment(
          "released",
          `released v${released.value.version}`,
          released.value.gateResults.map((gate) => `${gate.name}: ${gate.conclusion}`),
        );
      }),
    );

    yield* comment("done", "done", [
      `Fixed in ${prUrl}, merged as ${mergeSha}, released from ${releaseSha}.`,
    ]);
    yield* step(
      "mark-done",
      { returns: Schema.String },
      io(() => markDone(config.base, itemKey)),
    );
    return { itemKey, pullRequest: prUrl, mergeSha, releaseSha };
  }),
);

const Inspected = Schema.Union([
  Schema.Struct({ action: Schema.Literal("start"), itemKey: Schema.String }),
  Schema.Struct({ action: Schema.Literal("skip"), reason: Schema.String }),
]);

export const softwareFactoryHook = workflow(
  "software-factory-hook",
  {
    version: 1,
    payload: WebhookRequest,
    // TruSphere's event id names the run, so a redelivered event starts nothing new.
    triggers: [
      webhook("trusphere-work", {
        key: (request) => {
          const id = request.headers["x-trusphere-event-id"];
          return id ? `event/${id}` : undefined;
        },
      }),
    ],
  },
  Effect.fn(function* (request) {
    const inspected = yield* step(
      "inspect",
      { returns: Inspected },
      io(async (): Promise<typeof Inspected.Type> => {
        const verdict = verifySignature(
          await webhookSecret(),
          request.body,
          request.headers[SIGNATURE_HEADER],
          {
            // oxlint-disable-next-line effecttsgo/global-date -- read inside the step, so a replay keeps the verdict.
            now: Math.floor(Date.now() / 1000),
          },
        );
        if (!verdict.ok) return { action: "skip", reason: verdict.reason };
        const event = parseWorkEvent(request.body);
        const reason = eventSkipReason(event);
        if (reason !== null || !event.ok || event.itemKey === null) {
          return { action: "skip", reason: reason ?? "not an item event" };
        }
        return { action: "start", itemKey: event.itemKey };
      }),
    );
    if (inspected.action === "skip") return yield* skip(inspected.reason);
    const itemKey = inspected.itemKey;
    const labelled = yield* step(
      "labelled",
      { returns: Schema.Boolean },
      Effect.flatMap(trusphereBase, (base) => io(() => isProblemReport(base, itemKey))),
    );
    if (!labelled) return yield* skip(`${itemKey} is not labelled problem-report`);
    const started = yield* step(
      "start",
      { returns: Schema.String },
      Effect.map(
        start(softwareFactory, { itemKey }, { key: `item/${itemKey}/` }),
        (run) => run.runId,
      ),
    );
    return { itemKey, runId: started };
  }),
);

export const softwareFactorySweep = workflow(
  "software-factory-sweep",
  { version: 1, payload: Tick, triggers: [every("30 minutes")] },
  Effect.fn(function* () {
    const items = yield* step(
      "sweep",
      { returns: Schema.Array(Schema.String) },
      Effect.gen(function* () {
        const keys = yield* Effect.flatMap(trusphereBase, (base) =>
          io(() => openProblemReports(base)),
        );
        for (const itemKey of keys) {
          yield* start(softwareFactory, { itemKey }, { key: `item/${itemKey}/` });
        }
        return keys;
      }),
    );
    // A sweep that only re-confirms known items stays out of run lists.
    return yield* skip(`checked ${items.length} open problem report(s)`);
  }),
);
