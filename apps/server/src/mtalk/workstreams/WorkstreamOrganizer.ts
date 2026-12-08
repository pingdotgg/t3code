import { PLACEMENT_INSTRUCTIONS, BRIEF_INSTRUCTIONS } from "./prompts.ts";
import * as Cache from "effect/Cache";
import * as Option from "effect/Option";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as DateTime from "effect/DateTime";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import {
  WorkstreamError,
  ProjectId,
  type WorkstreamBriefWriteResult,
  type WorkstreamBriefReadResult,
  type WorkstreamPlaceResult,
  type WorkstreamStatus,
  type WorkstreamPlaceInput,
  type WorkstreamPlacement,
  type WorkstreamBriefWriteInput,
  type WorkstreamBrief,
} from "@t3tools/contracts";
import {
  placementPrepass,
  shouldPlace,
  threadKey,
  ruleLinks,
  validWorkstreamName,
  workstreamNames,
  placementEligible,
  visiblePrs,
  ownedPr,
} from "@t3tools/shared/mtalk/workstreamPlacement";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as ProviderRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ServerConfig from "../../config.ts";
import * as SourceControl from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { WorkstreamDb } from "./WorkstreamDb.ts";
import { readEvidence, readDigests } from "./WorkstreamEvidence.ts";
import { cheapModelStatus, signedInAccounts } from "./cheapModels.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
// Group-shaped output: asking for groups makes the model cluster instead of labelling one thread at a time.
const PlacementOutput = Schema.Struct({
  workstreams: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      goal: Schema.String,
      keys: Schema.Array(Schema.String),
    }).pipe(Schema.catchDecoding(() => Effect.succeedSome({ name: "", goal: "", keys: [] }))),
  ),
});
const BriefOutput = Schema.Struct({
  goal: Schema.String,
  where: Schema.String,
  nextStep: Schema.String,
  replies: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      suggestions: Schema.Array(Schema.String).check(Schema.isMaxLength(3)),
    }),
  ),
});
export class WorkstreamOrganizer extends Context.Service<
  WorkstreamOrganizer,
  {
    readonly rename: (
      from: string,
      to: string,
      merge: boolean,
    ) => Effect.Effect<void, WorkstreamError>;
    readonly evidence: (
      ids?: Parameters<typeof readDigests>[1],
    ) => Effect.Effect<readonly import("@t3tools/contracts").WorkstreamEvidence[], WorkstreamError>;
    readonly digest: (
      ids: Parameters<typeof readDigests>[1],
    ) => Effect.Effect<readonly import("@t3tools/contracts").WorkstreamDigest[], WorkstreamError>;
    readonly status: () => Effect.Effect<WorkstreamStatus, WorkstreamError>;
    readonly forget: (
      threads: readonly { environmentId: string; threadId: string }[],
    ) => Effect.Effect<void, WorkstreamError>;
    readonly place: (
      input: WorkstreamPlaceInput,
    ) => Effect.Effect<WorkstreamPlaceResult, WorkstreamError>;
    readonly briefRead: (name: string) => Effect.Effect<WorkstreamBriefReadResult, WorkstreamError>;
    readonly briefWrite: (
      input: WorkstreamBriefWriteInput,
    ) => Effect.Effect<WorkstreamBriefWriteResult, WorkstreamError>;
  }
>()("t3/mtalk/workstreams/WorkstreamOrganizer") {}

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const registry = yield* ProviderRegistry.ProviderInstanceRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const generator = yield* TextGeneration.TextGeneration;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const sourceControl = yield* SourceControl.SourceControlProviderRegistry;
  const identity = yield* ServerEnvironment.ServerEnvironment;
  const random = yield* SecureRandom.SecureRandom;
  const sql = yield* SqlClient.SqlClient;
  const db = yield* Effect.acquireRelease(
    Effect.try({
      try: () => new WorkstreamDb(path.join(path.dirname(config.dbPath), "workstreams.sqlite")),
      catch: (cause) => new WorkstreamError({ stage: "store", cause }),
    }),
    (db) => Effect.sync(() => db.close()),
  );
  const store = <A>(fn: () => A) =>
    Effect.try({ try: fn, catch: (cause) => new WorkstreamError({ stage: "store", cause }) });
  const json = (value: unknown) =>
    encodeJson(value).pipe(
      Effect.mapError((cause) => new WorkstreamError({ stage: "encode", cause })),
    );
  const modelStatus = Effect.fn("WorkstreamOrganizer.modelStatus")(function* () {
    const providers = yield* registry.listInstances.pipe(
      Effect.flatMap((instances) => Effect.forEach(instances, (i) => i.snapshot.getSnapshot)),
    );
    const config = yield* settings.getSettings.pipe(
      Effect.mapError((cause) => new WorkstreamError({ stage: "settings", cause })),
    );
    return cheapModelStatus(providers, config, DateTime.toEpochMillis(yield* DateTime.now));
  });
  const accounts = yield* Effect.cachedWithTTL(
    sourceControl.discover.pipe(
      Effect.map((discovered) => signedInAccounts(discovered.map((p) => p.auth))),
    ),
    "10 minutes",
  );
  const defaultBranches = yield* Cache.makeWith(
    Effect.fn("WorkstreamOrganizer.defaultBranch")(function* (projectId: ProjectId) {
      const project = yield* projects
        .get(projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(project)) return null;
      const cwd = project.value.workspaceRoot;
      return yield* sourceControl.resolve({ cwd }).pipe(
        Effect.flatMap((provider) => provider.getDefaultBranch({ cwd })),
        Effect.orElseSucceed(() => null),
      );
    }),
    {
      capacity: 1_000,
      timeToLive: (exit) =>
        exit._tag === "Success" && exit.value !== null ? "1 hour" : "2 minutes",
    },
  );
  const status = Effect.fn("WorkstreamOrganizer.status")(function* () {
    return {
      ...(yield* modelStatus()),
      accounts: yield* accounts,
      placements: yield* store(() => db.placements()),
    };
  });
  const briefRead = Effect.fn("WorkstreamOrganizer.briefRead")((name: string) =>
    store(() => ({ brief: db.brief(name), goal: db.goal(name) })),
  );
  const place = Effect.fn("WorkstreamOrganizer.place")(function* (input: WorkstreamPlaceInput) {
    const choice = yield* modelStatus();
    if (choice.state === "unconfigured") return { placements: [], ran: false };
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const token = yield* random
      .uuidV4()
      .pipe(Effect.mapError((cause) => new WorkstreamError({ stage: "random", cause })));
    if (!(yield* store(() => db.claim("@placement", token, now))))
      return { placements: [], ran: false, nextAt: yield* store(() => db.placementNextAt()) };
    const placements = yield* Effect.gen(function* () {
      const remembered = new Map(
        (yield* store(() => db.placements())).map((p) => [threadKey(p), p]),
      );
      const names = workstreamNames(input.threads);
      const nameSet = yield* json(names);
      const eligible = input.threads.filter((t) =>
        shouldPlace(t, remembered.get(threadKey(t)), now, nameSet),
      );
      const rules = placementPrepass(input.threads, input.accounts, now).filter((r) =>
        placementEligible(r.thread, now),
      );
      const results: WorkstreamPlacement[] = rules.map((r) => ({
        environmentId: r.thread.environmentId,
        threadId: r.thread.threadId,
        name: r.name,
        model: choice.model!,
        reason: "rule",
        rule: r.reason,
        via: { environmentId: r.via.environmentId, threadId: r.via.threadId },
        messageCount: r.thread.messageCount,
        recordedAt: now,
      }));
      const remaining = eligible.filter((t) => !results.some((p) => threadKey(p) === threadKey(t)));
      // A failed cross-machine tag write can retry the saved proposal without another model call.
      const pending = remaining.filter((t) => {
        const p = remembered.get(threadKey(t));
        return p?.name != null && now - (p.recordedAt ?? 0) < 600_000;
      });
      results.push(...pending.map((t) => remembered.get(threadKey(t))!));
      const batch = remaining.filter((t) => !pending.includes(t)).slice(0, 80);
      if (
        batch.length &&
        choice.state === "ready" &&
        choice.selection &&
        (yield* store(() => db.placementReady(now)))
      ) {
        const context = batch.map((t, i) => {
          const d = input.digests.find((d) => threadKey(d) === threadKey(t));
          return {
            key: String(i + 1),
            title: t.title.slice(0, 80),
            project: t.project.slice(0, 40),
            branch: t.branch?.slice(0, 40),
            prs: visiblePrs(t)
              .filter((p) => ownedPr(p, input.accounts))
              .slice(0, 2)
              .map((p) => ({ number: p.number, title: p.snapshot?.title.slice(0, 40) })),
            firstUser: d?.firstUser.slice(0, 80),
            lastUser: d?.lastUser.slice(0, 80),
            links: batch.flatMap((b, j) =>
              i !== j && ruleLinks(t, b, input.accounts) ? [String(j + 1)] : [],
            ),
          };
        });
        const existingGoals = yield* store(() =>
          names.map((name) => {
            const brief = db.brief(name);
            const goal = db.goal(name);
            return { name, goal: brief?.goal ?? goal ?? "" };
          }),
        );
        const generated = yield* generator
          .generateWorkstreamJson({
            cwd: path.dirname(config.dbPath),
            modelSelection: choice.selection!,
            outputSchema: PlacementOutput,
            prompt: `${PLACEMENT_INSTRUCTIONS} Existing workstreams: ${yield* json(existingGoals)}. Threads: ${yield* json(context)}`,
          })
          .pipe(
            Effect.timeout("3 minutes"),
            Effect.mapError((cause) => new WorkstreamError({ stage: "placement", cause })),
            Effect.result,
          );
        const completedAt = DateTime.toEpochMillis(yield* DateTime.now);
        yield* store(() => db.placementResult(completedAt, generated._tag === "Success"));
        if (generated._tag === "Success") {
          const answered = batch.map((t, i) => {
            const group = generated.success.workstreams.find((w) => w.keys.includes(String(i + 1)));
            let name: string | null = null;
            let goal = "";
            if (group) {
              const trimmed = group.name
                .replace(/[/\\?#%]/g, " ")
                .replace(/ +/g, " ")
                .trim();
              const existing = names.find((n) => n.toLowerCase() === trimmed.toLowerCase());
              if (validWorkstreamName(trimmed) && (existing || trimmed.length <= 40)) {
                name = existing ?? trimmed;
                goal = group.goal.slice(0, 400);
              }
            }
            return { t, name, goal };
          });
          // A new workstream needs at least two threads; a lone thread waits for a better fit.
          const newNameCounts = new Map<string, number>();
          for (const a of answered)
            if (a.name && !names.includes(a.name))
              newNameCounts.set(a.name, (newNameCounts.get(a.name) ?? 0) + 1);
          const acceptedNames = answered.flatMap(({ name }) =>
            name && (names.includes(name) || (newNameCounts.get(name) ?? 0) >= 2) ? [name] : [],
          );
          const finalNameSet = yield* json([...new Set([...names, ...acceptedNames])].sort());
          for (const { t, name: proposed, goal } of answered) {
            const name =
              proposed && !names.includes(proposed) && (newNameCounts.get(proposed) ?? 0) < 2
                ? null
                : proposed;
            results.push({
              environmentId: t.environmentId,
              threadId: t.threadId,
              name,
              model: choice.model!,
              reason: "model",
              messageCount: t.messageCount,
              recordedAt: completedAt,
              nameSet: finalNameSet,
            });
            if (name && goal)
              yield* store(() => {
                const brief = db.brief(name);
                if (!brief) db.saveGoal(name, goal);
              });
          }
        }
      }
      yield* store(() => {
        for (const p of results) db.savePlacement(p);
      });
      return results;
    }).pipe(Effect.ensuring(store(() => db.release("@placement", token)).pipe(Effect.orDie)));
    return { placements, ran: true, nextAt: yield* store(() => db.placementNextAt()) };
  });
  const briefWrite = Effect.fn("WorkstreamOrganizer.briefWrite")(function* (
    input: WorkstreamBriefWriteInput,
  ) {
    const choice = yield* modelStatus();
    if (choice.state !== "ready" || !choice.selection)
      return { brief: (yield* briefRead(input.name)).brief, written: false };
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const token = yield* random
      .uuidV4()
      .pipe(Effect.mapError((cause) => new WorkstreamError({ stage: "random", cause })));
    if (!(yield* store(() => db.claim(input.name, token, now, input.activity, input.refresh))))
      return { brief: (yield* briefRead(input.name)).brief, written: false };
    return yield* Effect.gen(function* () {
      const digests = input.digests.slice(0, 12);
      const generated = yield* generator
        .generateWorkstreamJson({
          cwd: path.dirname(config.dbPath),
          modelSelection: choice.selection!,
          outputSchema: BriefOutput,
          prompt: `${BRIEF_INSTRUCTIONS} Workstream: ${yield* json(input.name)}. Threads: ${yield* json(digests.map((d, i) => ({ key: String(i + 1), title: d.title, state: d.state, firstUser: d.firstUser, lastUser: d.lastUser, ownerMessages: d.ownerMessages, lastAssistant: d.lastAssistant })))}. Unavailable thread context (do not infer contents): ${yield* json((input.unavailable ?? []).map((t) => ({ title: t.title })))}. PRs: ${yield* json(input.prs.map((p) => ({ number: p.number, snapshot: p.snapshot })))}`,
        })
        .pipe(
          Effect.timeout("3 minutes"),
          Effect.mapError((cause) => new WorkstreamError({ stage: "brief", cause })),
        );
      const brief: WorkstreamBrief = {
        ...generated,
        name: input.name,
        model: choice.model!,
        writtenAt: now,
        activity: input.activity,
        replies: generated.replies.flatMap((r) => {
          const d = digests.find((_, i) => String(i + 1) === r.key);
          return d
            ? [
                {
                  environmentId: d.environmentId,
                  threadId: d.threadId,
                  suggestions: r.suggestions,
                },
              ]
            : [];
        }),
      };
      yield* store(() => db.saveBrief(brief));
      return { brief, written: true };
    }).pipe(Effect.ensuring(store(() => db.release(input.name, token, true)).pipe(Effect.orDie)));
  });
  const environmentId = (yield* identity.getDescriptor).environmentId;
  // Capture SQL in the service layer, not in transports.

  return WorkstreamOrganizer.of({
    status,
    rename: Effect.fn("WorkstreamOrganizer.rename")((from, to, merge) =>
      store(() => db.rename(from, to, merge)),
    ),
    forget: Effect.fn("WorkstreamOrganizer.forget")((threads) => store(() => db.forget(threads))),
    place,
    briefRead,
    briefWrite,
    evidence: Effect.fn("WorkstreamOrganizer.evidence")(function* (ids) {
      const records = yield* readEvidence(environmentId, ids).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      const threadProjects = records.length
        ? yield* sql<{
            thread_id: string;
            project_id: string;
          }>`SELECT thread_id,project_id FROM orchestration_v2_projection_threads WHERE ${sql.in(
            "thread_id",
            records.map((r) => r.threadId),
          )} AND deleted_at IS NULL`.pipe(
            Effect.mapError((cause) => new WorkstreamError({ stage: "evidence", cause })),
          )
        : [];
      const requestedProjects = new Set(threadProjects.map((t) => t.project_id));
      const branches = new Map(
        yield* Effect.forEach([...requestedProjects], (id) =>
          Cache.get(defaultBranches, ProjectId.make(id)).pipe(
            Effect.map((branch) => [id, branch] as const),
          ),
        ),
      );
      return records.map((e) => ({
        ...e,
        defaultBranch:
          branches.get(threadProjects.find((p) => p.thread_id === e.threadId)?.project_id ?? "") ??
          null,
      }));
    }),
    digest: Effect.fn("WorkstreamOrganizer.digest")((ids) =>
      readDigests(environmentId, ids).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
    ),
  });
});
export const layer = Layer.effect(WorkstreamOrganizer, make);
