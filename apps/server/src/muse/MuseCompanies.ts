import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  MuseBridgeError,
  type MuseCompanyAccess,
  type MuseCompanyAction,
  MuseCompanyGrant,
} from "@t3tools/contracts/muse";
import type { DirectTask } from "@t3tools/provider-agent-bridge/server/AgentBridgeHub";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

const Saved = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ ...MuseCompanyGrant.fields, revision: Schema.String })),
);
type Entry = (typeof Saved.Type)[number];
const decode = Schema.decodeEffect(Saved);
const encode = Schema.encodeEffect(Saved);
const denied = "Muse access is off for this company. The owner can enable it in Company settings.";
const revoked = "The owner revoked Muse access before this request finished.";
const failure = (message: string) => new MuseBridgeError({ message });

export const makeCompanies = Effect.fn("MuseCompanies.make")(function* (
  personalId: string,
  initial: readonly Entry[],
  save: (entries: readonly Entry[]) => Effect.Effect<void, MuseBridgeError>,
) {
  const random = yield* SecureRandom.SecureRandom;
  const grants = new Map(initial.map((entry) => [entry.projectId, entry]));
  const lock = yield* Semaphore.make(1);
  const active = new Map<
    string,
    {
      projectId: ProjectId;
      files: boolean;
      cancel: Deferred.Deferred<never, string>;
      revoked: boolean;
    }
  >();
  const held = new Map<
    string,
    {
      projectId: ProjectId;
      reply: MuseCompanyAccess["reviews"][number];
      decision: Deferred.Deferred<boolean>;
    }
  >();
  function grant(projectId: ProjectId): Entry {
    return grants.get(projectId) ?? { projectId, mode: "off", files: false, revision: "" };
  }
  const get = Effect.fn("MuseCompanies.get")(function (projectId: ProjectId) {
    return Effect.sync(() =>
      projectId === personalId
        ? null
        : {
            ...grant(projectId),
            active: [...active.values()].filter((t) => t.projectId === projectId && !t.revoked)
              .length,
            reviews: [...held.values()]
              .filter((t) => t.projectId === projectId)
              .map((t) => t.reply),
          },
    );
  });
  const change = Effect.fn("MuseCompanies.change")(
    function* (action: MuseCompanyAction) {
      const { projectId } = action;
      if (projectId === personalId)
        return yield* failure("Personal threads cannot be shared as a company.");
      if (action._tag === "decide") {
        const pending = held.get(action.reviewId);
        if (!pending || pending.projectId !== projectId || grant(projectId).mode === "off")
          return yield* failure("This review has ended.");
        held.delete(action.reviewId);
        yield* Deferred.succeed(pending.decision, action.share);
        return;
      }
      if (grant(projectId).revision !== action.revision)
        return yield* failure("Access changed. Refresh before saving.");
      const entry = {
        projectId,
        mode: action.mode,
        files: action.mode !== "off" && action.files,
        revision: yield* random.uuidV4(),
      };
      const next = new Map(grants).set(projectId, entry);
      yield* save([...next.values()]);
      grants.set(projectId, entry);
      for (const [id, t] of active) {
        if (t.projectId !== projectId || (entry.mode !== "off" && (!t.files || entry.files)))
          continue;
        t.revoked = true;
        held.delete(id);
        yield* Deferred.fail(t.cancel, revoked);
      }
    },
    Effect.uninterruptible,
    lock.withPermits(1),
  );

  const run = Effect.fn("MuseCompanies.run")(function* (
    threadId: ThreadId,
    task: DirectTask,
    deliver: (authorize: () => Promise<boolean>) => Effect.Effect<string, string>,
  ) {
    const { projectId } = task;
    if (projectId === personalId || task.ownerDirect === true)
      return yield* deliver(() => Promise.resolve(true));
    const id = yield* random.uuidV4();
    const state = {
      projectId,
      files: task.attachments.length > 0,
      cancel: yield* Deferred.make<never, string>(),
      revoked: false,
    };
    const allowed = () =>
      !state.revoked && grant(projectId).mode !== "off" && (!state.files || grant(projectId).files);
    if (grant(projectId).mode === "off") return yield* Effect.fail(denied);
    if (!allowed()) return yield* Effect.fail("File sharing with Muse is off for this company.");
    active.set(id, state);
    const work = Effect.gen(function* () {
      const text = yield* deliver(() => Promise.resolve(allowed()));
      if (!allowed()) return yield* Effect.fail(revoked);
      if (grant(projectId).mode === "review") {
        const decision = yield* Deferred.make<boolean>();
        held.set(id, { projectId, reply: { id, threadId, title: task.title, text }, decision });
        if (task.notice)
          yield* task.notice(
            "Muse replied. Waiting for the owner to review it in Company.",
            "info",
          );
        const share = yield* Deferred.await(decision).pipe(
          Effect.timeoutOrElse({
            duration: "24 hours",
            orElse: () => Effect.fail("The private Muse review expired."),
          }),
        );
        if (!share) return yield* Effect.fail("The owner withheld the Muse reply.");
      }
      if (!allowed()) return yield* Effect.fail(revoked);
      return text;
    });
    return yield* work.pipe(
      Effect.raceFirst(Deferred.await(state.cancel)),
      Effect.ensuring(
        Effect.sync(() => {
          held.delete(id);
          active.delete(id);
        }),
      ),
    );
  });
  return { get, change, run };
});

export const openCompanies = Effect.fn("MuseCompanies.open")(function* (
  filePath: string,
  personalId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const entries = (yield* fs.exists(filePath))
    ? yield* decode(yield* fs.readFileString(filePath))
    : [];
  return yield* makeCompanies(personalId, entries, (values) =>
    encode(values).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.mapError(() => failure("Could not save Muse company access.")),
    ),
  );
});
