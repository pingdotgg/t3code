import * as NodeUtil from "node:util";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import {
  SkillCatalog,
  skillFailureMessage,
  SkillAction,
  type SkillEditAction,
  SkillJob,
  type SkillInspect,
  type SkillInspection,
  type DiscoveredSkill,
  SkillManagerError,
  type ManagedSkill,
  type SkillMutation,
  type SkillSnapshot,
  type SkillSource,
  type SkillTarget,
  type SkillOrigin,
  type SkillCopySource,
  type SkillCopyPackage,
  type SkillCopyInput,
  type SkillCopyPreviewInput,
  type SkillCopyPreview,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { routineSpan } from "@t3tools/shared/observability";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { makeSkillDiscovery } from "./SkillDiscovery.ts";
import { makeSkillStore } from "./SkillStore.ts";
import { makeSkillStorageGc } from "./SkillStorageGc.ts";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SkillPackages from "./SkillPackages.ts";
import * as SkillHost from "./SkillHost.ts";
import { makeSkillCopy } from "./SkillCopy.ts";

const actionKey = Schema.encodeSync(Schema.fromJsonString(SkillAction));
const isSkillManagerError = Schema.is(SkillManagerError);
// Edited file text can be large; job history and snapshots keep only what identifies the edit.
const compactJobInput = (input: SkillAction): SkillAction => {
  if (input.type !== "edit") return input;
  return {
    type: "edit",
    id: input.id,
    digest: input.digest,
    ...(input.file !== undefined ? { file: input.file } : {}),
    ...(input.delete === true ? { delete: true } : {}),
  };
};
const portableCopyOrigin = <A extends { readonly source: { readonly kind: SkillSource["kind"] } }>(
  origin: A | undefined,
) => (origin && origin.source.kind !== "local" ? origin : undefined);
const initial: SkillCatalog = {
  lastFailure: null,
  skills: [],
  customTargets: [],
  sources: [
    {
      id: "local",
      label: "Local import",
      kind: "local",
      enabled: true,
      executable: "",
      registry: "",
    },
    {
      id: "community",
      label: "Git / HTTP",
      kind: "skills",
      enabled: true,
      executable: "",
      registry: "https://registry.npmjs.org",
    },
    {
      id: "meituan",
      label: "Meituan Skills",
      kind: "mtskills",
      enabled: false,
      executable: "mtskills",
      registry: "http://r.npm.sankuai.com",
    },
  ],
};
const STORAGE_GC_FALLBACK_INTERVAL_MS = 60 * 60 * 1_000;
export class SkillManager extends Context.Service<
  SkillManager,
  {
    readonly mutate: (input: SkillMutation) => Effect.Effect<void, SkillManagerError>;
    readonly edit: (
      input: SkillEditAction,
    ) => Effect.Effect<{ readonly digest: string }, SkillManagerError>;
    readonly inspect: (input: SkillInspect) => Effect.Effect<SkillInspection, SkillManagerError>;
    readonly exportSkill: (
      input: SkillCopySource,
    ) => Effect.Effect<SkillCopyPackage, SkillManagerError>;
    readonly previewCopy: (
      input: SkillCopyPreviewInput,
    ) => Effect.Effect<SkillCopyPreview, SkillManagerError>;
    readonly copy: (input: SkillCopyInput) => Effect.Effect<void, SkillManagerError>;
    readonly tick: Effect.Effect<void>;
    readonly snapshot: Effect.Effect<SkillSnapshot, SkillManagerError>;
    readonly changes: Stream.Stream<SkillSnapshot, SkillManagerError>;
    readonly meituanSource: Stream.Stream<SkillSource | undefined>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/skills/SkillManager") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const packages = yield* SkillPackages.SkillPackages;
  const host = yield* SkillHost.SkillHost;
  const discovery = yield* makeSkillDiscovery;
  const copies = yield* makeSkillCopy;
  const store = yield* makeSkillStore;
  const storageGc = yield* makeSkillStorageGc;
  const random = yield* SecureRandom.SecureRandom;
  const root = path.join(config.stateDir, "skills");
  const inside = (parent: string, child: string) =>
    child === parent || child.startsWith(parent + path.sep);
  const catalog = yield* store.load(initial);
  const state = yield* Ref.make<SkillCatalog>(catalog);
  const revision = yield* SubscriptionRef.make(0);
  const writeLock = yield* Semaphore.make(1);
  const jobLock = yield* Semaphore.make(1);
  const copyLock = yield* Semaphore.make(1);
  const runningJob = yield* Ref.make<string | null>(null);
  const editWaiters = yield* Ref.make<
    Map<string, Deferred.Deferred<{ readonly digest: string }, SkillManagerError>>
  >(new Map());
  yield* Effect.addFinalizer(() =>
    Ref.get(editWaiters).pipe(
      Effect.flatMap((waiters) =>
        Effect.gen(function* () {
          if (waiters.size === 0) return;
          yield* Ref.set(editWaiters, new Map());
          for (const waiter of waiters.values())
            yield* Deferred.fail(
              waiter,
              new SkillManagerError({ operation: "edit", reason: "interrupted" }),
            ).pipe(Effect.ignore);
        }),
      ),
      Effect.ignore,
    ),
  );
  const batchFetchCache = yield* Ref.make<
    Map<
      string,
      {
        readonly staging: string;
        readonly candidates: ReadonlyArray<{
          readonly name: string;
          readonly description: string;
          readonly directory: string;
        }>;
      }
    >
  >(new Map());
  yield* Effect.addFinalizer(() =>
    Ref.get(batchFetchCache).pipe(
      Effect.flatMap((cache) =>
        Effect.forEach(
          [...cache.values()],
          (entry) => fs.remove(entry.staging, { recursive: true, force: true }).pipe(Effect.ignore),
          { discard: true },
        ),
      ),
      Effect.ignore,
    ),
  );
  const discoveries = yield* Ref.make<ReadonlyArray<DiscoveredSkill>>([]);
  const populatedTargets = yield* Ref.make<ReadonlySet<string>>(new Set());
  const scannedAt = yield* Ref.make<string | undefined>(undefined);
  const operation = yield* Ref.make<string | null>(null);
  const gcDirty = yield* Ref.make(true);
  const lastGcAt = yield* Ref.make<number | null>(null);
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const save = Effect.fn("SkillManager.save")(function* (
    next: SkillCatalog,
    options?: { readonly markGcDirty?: boolean },
  ) {
    yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        yield* store.saveCatalog(next);
        yield* Ref.set(state, { ...next, jobs: (yield* Ref.get(state)).jobs ?? [] });
        // Set inside the lock, after the write, so a GC that clears the flag while this save
        // waits cannot swallow the dirty signal.
        if (options?.markGcDirty !== false) yield* Ref.set(gcDirty, true);
        yield* SubscriptionRef.update(revision, (n) => n + 1);
      }),
    );
  });
  const saveJobs = Effect.fn("SkillManager.saveJobs")(function* (
    update: (jobs: ReadonlyArray<SkillJob>) => ReadonlyArray<SkillJob>,
  ) {
    yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(state);
        const { retained, pruned } = yield* store.saveJobs(update(current.jobs ?? []));
        yield* Ref.set(state, { ...current, jobs: retained });
        // Set inside the lock, after the write, so a GC that clears the flag while this save
        // waits cannot swallow the dirty signal.
        yield* Ref.set(gcDirty, true);
        yield* SubscriptionRef.update(revision, (n) => n + 1);
        for (const job of pruned) {
          if (job.input.type === "copy")
            yield* copies.discard(job.input.workKey).pipe(Effect.ignore);
        }
      }),
    );
  });
  const replace = Effect.fn("SkillManager.replace")(function* (skill: ManagedSkill) {
    const current = yield* Ref.get(state);
    yield* save({
      ...current,
      skills: current.skills.some((entry) => entry.id === skill.id)
        ? current.skills.map((entry) => (entry.id === skill.id ? skill : entry))
        : [...current.skills, skill],
    });
  });
  const get = Effect.fn("SkillManager.get")(function* (id: string) {
    const skill = (yield* Ref.get(state)).skills.find((entry) => entry.id === id);
    if (!skill) return yield* new SkillManagerError({ operation: "read", reason: "not-found" });
    return skill;
  });
  const canonicalDirectory = Effect.fn("SkillManager.canonicalDirectory", {
    attributes: routineSpan,
  })((directory: string) =>
    fs.realPath(directory).pipe(Effect.orElseSucceed(() => path.resolve(directory))),
  );
  const resolveTargets = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    const hostList = yield* host.targets;
    const hostIds = new Set(hostList.map((target) => target.id));
    const targets = new Map(hostList.map((target) => [target.id, target]));
    for (const target of current.customTargets) targets.set(target.id, target);
    const resolved = yield* Effect.forEach([...targets.values()], (target) =>
      canonicalDirectory(target.directory).pipe(
        Effect.map((directory) => ({
          ...target,
          directory,
          enabled: !current.targetSettings?.some(
            (setting) => setting.directory === directory && setting.state === "disabled",
          ),
        })),
      ),
    );
    const isRemoved = (directory: string) =>
      current.targetSettings?.some(
        (setting) => setting.directory === directory && setting.state === "removed",
      ) ?? false;
    return {
      active: resolved.filter((target) => !isRemoved(target.directory)),
      removed: resolved.filter((target) => hostIds.has(target.id) && isRemoved(target.directory)),
    };
  });
  const allTargets = resolveTargets.pipe(Effect.map((result) => result.active));
  const hostTargetSummary = Effect.gen(function* () {
    const hostList = yield* host.targets;
    const resolved = yield* Effect.forEach(hostList, (target) =>
      canonicalDirectory(target.directory).pipe(
        Effect.map((directory) => ({ id: target.id, label: target.label, directory })),
      ),
    );
    return {
      directories: new Set(resolved.map((target) => target.directory)),
      signature: resolved
        .map((target) => `${target.id}\0${target.label}\0${target.directory}`)
        .toSorted()
        .join("\n"),
    };
  });
  const selectedTargets = Effect.fn("SkillManager.selectedTargets")(function* (
    targets: ReadonlyArray<SkillTarget>,
    selection: ReadonlyArray<string>,
    key: "id" | "directory" = "id",
  ) {
    const selected: SkillTarget[] = [];
    for (const value of new Set(selection)) {
      const target = targets.find((entry) => entry[key] === value);
      if (!target)
        return yield* new SkillManagerError({ operation: "target", reason: "not-found" });
      if (!target.enabled)
        return yield* new SkillManagerError({ operation: "target", reason: "target-disabled" });
      if (!selected.some((entry) => entry.directory === target.directory)) selected.push(target);
    }
    return selected;
  });
  const activePath = (id: string) => path.join(root, "active", id);
  const withCopiedOrigin = <A extends { identity?: string; origin?: SkillOrigin }>(
    description: A,
    current: SkillCatalog,
  ) => {
    const copied = current.copiedOrigins?.find((entry) => entry.directory === description.identity);
    if (!copied) return description;
    const source = current.sources.find((entry) => entry.id === copied.origin.sourceId);
    return source && source.kind !== "local"
      ? { ...description, origin: copied.origin }
      : description;
  };
  const versionPath = (id: string, digest: string) => path.join(root, "versions", id, digest);
  const baselinePath = (id: string, digest: string) => path.join(root, "baselines", id, digest);
  const packagePath = Effect.fn("SkillManager.packagePath")(function* (id: string, digest: string) {
    const baseline = baselinePath(id, digest);
    return (yield* fs.exists(baseline)) ? baseline : versionPath(id, digest);
  });
  const linkPath = (skill: ManagedSkill, target: SkillTarget & { readonly entryName?: string }) =>
    path.join(target.directory, target.entryName ?? skill.name);
  const readLink = Effect.fn("SkillManager.readLink", { attributes: routineSpan })(function* (
    file: string,
  ) {
    return yield* fs.readLink(file).pipe(
      Effect.map((target) => path.resolve(path.dirname(file), target)),
      Effect.catchTags({
        PlatformError: (error) => {
          const cause = error.reason.cause;
          const notLink =
            typeof cause === "object" &&
            cause !== null &&
            "code" in cause &&
            cause.code === "EINVAL";
          return error.reason._tag === "NotFound" || notLink
            ? Effect.succeed(null)
            : Effect.fail(error);
        },
      }),
    );
  });
  const filePresent = Effect.fn("SkillManager.filePresent", { attributes: routineSpan })(function* (
    file: string,
  ) {
    return (yield* readLink(file)) !== null || (yield* fs.exists(file));
  });
  const externalPluginDirectory = /(?:^|[/\\])(?:plugins|\.system|\.plugin-cache)(?:[/\\]|$)/;
  // Read and edit through managed storage only: the original import locator may be gone and is
  // not authoritative for a T3-managed copy.
  const resolveManagedActiveDirectory = Effect.fn("SkillManager.resolveManagedActiveDirectory")(
    function* (skill: ManagedSkill, operation: string) {
      const realRoot = yield* fs.realPath(root).pipe(Effect.orElseSucceed(() => root));
      const managedRelative = (candidate: string) => {
        if (inside(realRoot, candidate)) return path.relative(realRoot, candidate);
        if (inside(root, candidate)) return path.relative(root, candidate);
        return undefined;
      };
      // Strictly inside managed storage: the root itself is not a skill directory.
      const isManaged = (candidate: string) => {
        const relative = managedRelative(candidate);
        return (
          relative !== undefined && relative.length > 0 && !externalPluginDirectory.test(relative)
        );
      };
      const outside = (candidate: string) =>
        new SkillManagerError({
          operation,
          reason: "invalid-package",
          diagnostics: `The active skill location resolves outside managed storage: ${candidate}`,
        });
      const link = activePath(skill.id);
      const info = yield* fs.lstat(link).pipe(Effect.option);
      if (info._tag === "Some" && info.value.type === "SymbolicLink") {
        const target = yield* readLink(link);
        if (target === null || !isManaged(target)) return yield* outside(target ?? link);
        const real = yield* fs.realPath(link).pipe(Effect.option);
        if (real._tag === "Some") {
          if (!isManaged(real.value)) return yield* outside(real.value);
          return real.value;
        }
        // A broken link that still points inside managed storage falls back to the stored copy.
      } else if (info._tag === "Some") {
        const real = yield* fs.realPath(link).pipe(Effect.option);
        if (real._tag === "Some") {
          if (!isManaged(real.value)) return yield* outside(real.value);
          return real.value;
        }
      }
      const fallbacks: Array<string> = [];
      if (skill.workKey) fallbacks.push(path.join(root, "working", skill.id, skill.workKey));
      if (skill.activeDigest) fallbacks.push(yield* packagePath(skill.id, skill.activeDigest));
      for (const fallback of fallbacks) {
        const real = yield* fs.realPath(fallback).pipe(Effect.option);
        if (real._tag === "Some" && isManaged(real.value)) return real.value;
      }
      return yield* new SkillManagerError({ operation, reason: "not-found" });
    },
  );
  const detach = Effect.fn("SkillManager.detach")(function* (
    skill: ManagedSkill,
    target: SkillTarget,
  ) {
    const file = linkPath(skill, target);
    const existingLink = yield* readLink(file);
    if (existingLink === activePath(skill.id)) yield* fs.remove(file);
    else if (
      (yield* filePresent(file)) &&
      !(yield* Ref.get(state)).skills.some(
        (other) => other.id !== skill.id && existingLink === activePath(other.id),
      )
    )
      return yield* new SkillManagerError({ operation: "detach", reason: "conflict" });
  });
  const syncBindings = Effect.fn("SkillManager.syncBindings")(function* (
    skill: ManagedSkill,
    directories?: ReadonlySet<string>,
  ) {
    const bindings: Array<ManagedSkill["bindings"][number]> = [];
    for (const target of skill.bindings) {
      if (directories && !directories.has(target.directory)) {
        bindings.push(target);
        continue;
      }
      const file = linkPath(skill, target);
      const result = yield* Effect.gen(function* () {
        yield* fs.makeDirectory(target.directory, { recursive: true });
        const existingLink = yield* readLink(file);
        if (existingLink === activePath(skill.id)) return "linked" as const;
        if (
          (yield* Ref.get(state)).skills.some(
            (other) => other.id !== skill.id && existingLink === activePath(other.id),
          )
        )
          return "conflict" as const;
        if (yield* filePresent(file)) {
          let backup: string | undefined;
          for (const entry of skill.backups ?? [])
            if (entry.original === file && !(yield* filePresent(entry.backup))) {
              backup = entry.backup;
              break;
            }
          if (!backup) {
            backup = path.join(
              root,
              "backups",
              skill.id,
              yield* random.uuidV4().pipe(Effect.orDie),
            );
            skill = { ...skill, backups: [...(skill.backups ?? []), { original: file, backup }] };
            // Journal the destination before moving files so restart recovery retains the original.
            yield* replace(skill);
          }
          yield* fs.makeDirectory(path.dirname(backup), { recursive: true });
          yield* fs.rename(file, backup);
          yield* fs.symlink(activePath(skill.id), file).pipe(
            Effect.tapError(() =>
              Effect.gen(function* () {
                if (!(yield* filePresent(file))) yield* fs.rename(backup, file);
              }),
            ),
          );
        } else yield* fs.symlink(activePath(skill.id), file);
        return "linked" as const;
      }).pipe(Effect.result);
      bindings.push({ ...target, status: result._tag === "Success" ? result.success : "missing" });
    }
    return { ...skill, bindings };
  });
  const switchActive = Effect.fn("SkillManager.switchActive")(function* (skill: ManagedSkill) {
    if (!skill.activeDigest) return skill;
    const link = activePath(skill.id);
    const expected = skill.workKey
      ? path.join(root, "working", skill.id, skill.workKey)
      : versionPath(skill.id, skill.activeDigest);
    if (!(yield* fs.exists(path.join(expected, "SKILL.md"))))
      return yield* new SkillManagerError({ operation: "activate", reason: "not-found" });
    yield* fs.makeDirectory(path.dirname(link), { recursive: true });
    const existing = yield* readLink(link);
    if (existing !== expected) {
      if (existing === null && (yield* fs.exists(link)))
        return yield* new SkillManagerError({ operation: "activate", reason: "conflict" });
      const temporary = `${link}.next`;
      if (yield* filePresent(temporary)) yield* fs.remove(temporary);
      yield* fs.symlink(expected, temporary);
      yield* fs.rename(temporary, link);
    }
    return yield* syncBindings(skill);
  });
  const validateEditInput = Effect.fn("SkillManager.validateEditInput")(function* (
    input: SkillEditAction,
  ) {
    const targetFile = input.file ?? "SKILL.md";
    const problem = SkillPackages.validateRelativeSkillPath(targetFile, { forbidReserved: true });
    if (problem)
      return yield* new SkillManagerError({
        operation: "edit",
        reason: "invalid-package",
        diagnostics: problem,
      });
    const invalid = (diagnostics: string) =>
      new SkillManagerError({ operation: "edit", reason: "invalid-package", diagnostics });
    const isDelete = input.delete === true;
    const hasContent = input.content !== undefined;
    const hasReplace = input.oldText !== undefined || input.newText !== undefined;
    if ([isDelete, hasContent, hasReplace].filter(Boolean).length !== 1)
      return yield* invalid("Use exactly one of `delete`, `content`, or `oldText` with `newText`.");
    if (isDelete) {
      if (input.file === undefined)
        return yield* invalid("Deleting a file requires an explicit `file` path.");
      if (targetFile.toLowerCase() === "skill.md")
        return yield* invalid("SKILL.md cannot be deleted.");
      if (input.replaceAll !== undefined)
        return yield* invalid("`replaceAll` only applies to text replacement.");
    }
    if (hasContent && input.replaceAll !== undefined)
      return yield* invalid("`replaceAll` only applies to text replacement.");
    if (
      hasReplace &&
      (input.oldText === undefined || input.oldText.length === 0 || input.newText === undefined)
    )
      return yield* invalid("Provide both a non-empty `oldText` and a `newText`.");
    for (const text of [input.content, input.oldText, input.newText])
      if (text?.includes("\0")) return yield* invalid("Skill text files cannot contain NUL bytes.");
    for (const text of [input.content, input.oldText, input.newText])
      if (
        text !== undefined &&
        new TextEncoder().encode(text).length > SkillPackages.MAX_SKILL_TEXT_FILE_BYTES
      )
        return yield* invalid(
          `Skill text files are limited to ${SkillPackages.MAX_SKILL_TEXT_FILE_BYTES} bytes.`,
        );
  });
  const applyEdit = Effect.fn("SkillManager.applyEdit")(
    function* (input: SkillEditAction) {
      yield* validateEditInput(input);
      const targetFile = input.file ?? "SKILL.md";
      const skill = yield* get(input.id);
      if (!skill.activeDigest)
        return yield* new SkillManagerError({ operation: "edit", reason: "not-found" });
      if (skill.status === "removing" || skill.status === "fetching")
        return yield* new SkillManagerError({
          operation: "edit",
          reason: "conflict",
          diagnostics: "The skill is being removed or fetched. Try again when it is ready.",
        });
      const activeReal = yield* resolveManagedActiveDirectory(skill, "edit");
      const currentPkg = yield* packages.inspect(activeReal);
      if (currentPkg.digest !== input.digest)
        return yield* new SkillManagerError({
          operation: "edit",
          reason: "candidate-changed",
          diagnostics: `Expected digest ${input.digest}, but current active digest is ${currentPkg.digest}.`,
        });
      const staging = path.join(root, "staging", yield* random.uuidV4().pipe(Effect.orDie));
      const stagedDir = path.join(staging, "package");
      return yield* Effect.gen(function* () {
        const nextPkg = yield* Effect.gen(function* () {
          // Copy first so symlinks and runtime caches never leak into the edited package.
          yield* packages.inspect(activeReal, stagedDir);
          const stagedRoot = yield* fs.realPath(stagedDir);
          const targetPath = path.join(stagedRoot, ...targetFile.split("/"));
          const invalid = (diagnostics: string) =>
            new SkillManagerError({ operation: "edit", reason: "invalid-package", diagnostics });
          if (input.delete === true) {
            const info = yield* fs.lstat(targetPath).pipe(Effect.option);
            if (info._tag === "None")
              return yield* new SkillManagerError({ operation: "edit", reason: "not-found" });
            if (info.value.type !== "File")
              return yield* invalid(`${targetFile} is not a regular file.`);
            const real = yield* fs.realPath(targetPath);
            if (!inside(stagedRoot, real))
              return yield* invalid(`${targetFile} escapes the package.`);
            yield* fs.remove(targetPath);
            let parent = path.dirname(targetPath);
            while (parent !== stagedRoot && inside(stagedRoot, parent)) {
              if ((yield* fs.readDirectory(parent)).length > 0) break;
              yield* fs.remove(parent, { recursive: true, force: true });
              parent = path.dirname(parent);
            }
          } else if (input.content !== undefined) {
            const segments = targetFile.split("/");
            let ancestor = stagedRoot;
            for (const segment of segments.slice(0, -1)) {
              ancestor = path.join(ancestor, segment);
              const info = yield* fs.lstat(ancestor).pipe(Effect.option);
              if (info._tag === "Some" && info.value.type !== "Directory")
                return yield* invalid(
                  `Cannot create ${targetFile} because ${path.relative(stagedRoot, ancestor)} is not a directory.`,
                );
            }
            const existing = yield* fs.lstat(targetPath).pipe(Effect.option);
            if (existing._tag === "Some" && existing.value.type !== "File")
              return yield* invalid(`${targetFile} is not a regular file.`);
            const parent = path.dirname(targetPath);
            yield* fs.makeDirectory(parent, { recursive: true });
            const realParent = yield* fs.realPath(parent);
            if (!inside(stagedRoot, realParent))
              return yield* invalid(`${targetFile} escapes the package.`);
            yield* fs.writeFileString(targetPath, input.content);
            if (existing._tag === "Some") yield* fs.chmod(targetPath, existing.value.mode & 0o777);
          } else {
            const info = yield* fs.lstat(targetPath).pipe(Effect.option);
            if (info._tag === "None")
              return yield* new SkillManagerError({ operation: "edit", reason: "not-found" });
            if (info.value.type !== "File")
              return yield* invalid(`${targetFile} is not a regular file.`);
            const real = yield* fs.realPath(targetPath);
            if (!inside(stagedRoot, real))
              return yield* invalid(`${targetFile} escapes the package.`);
            const contents = yield* fs.readFile(targetPath);
            if (contents.includes(0) || contents.length > SkillPackages.MAX_SKILL_TEXT_FILE_BYTES)
              return yield* invalid(
                `Skill text files are limited to ${SkillPackages.MAX_SKILL_TEXT_FILE_BYTES} bytes and cannot contain NUL bytes.`,
              );
            const decodedText = yield* Effect.try({
              try: () => new TextDecoder("utf-8", { fatal: true }).decode(contents),
              catch: () =>
                new SkillManagerError({
                  operation: "edit",
                  reason: "invalid-package",
                  diagnostics: "Skill text files must be valid UTF-8.",
                }),
            });
            // `String.replace` would expand `$&`/`$1` in the replacement; split/join is literal.
            const parts = decodedText.split(input.oldText!);
            const matches = parts.length - 1;
            if (matches === 0)
              return yield* new SkillManagerError({
                operation: "edit",
                reason: "conflict",
                diagnostics: `\`oldText\` was not found in ${targetFile}.`,
              });
            if (matches > 1 && input.replaceAll !== true)
              return yield* new SkillManagerError({
                operation: "edit",
                reason: "conflict",
                diagnostics: `\`oldText\` occurs ${matches} times in ${targetFile}; pass \`replaceAll: true\` to replace every occurrence.`,
              });
            const nextText = parts.join(input.newText!);
            if (new TextEncoder().encode(nextText).length > SkillPackages.MAX_SKILL_TEXT_FILE_BYTES)
              return yield* invalid(
                `Skill text files are limited to ${SkillPackages.MAX_SKILL_TEXT_FILE_BYTES} bytes.`,
              );
            yield* fs.writeFileString(targetPath, nextText);
            yield* fs.chmod(targetPath, info.value.mode & 0o777);
          }
          const result = yield* packages.inspect(stagedDir);
          if (result.name !== skill.name)
            return yield* invalid(
              `Editing ${targetFile} changed the skill name from ${skill.name} to ${result.name}; keep the SKILL.md name unchanged.`,
            );
          return result;
        });
        const stagedRoot = yield* fs.realPath(stagedDir);
        let updatedSkill = skill;
        if (currentPkg.digest !== skill.activeDigest) {
          const preservedBaseline = baselinePath(skill.id, currentPkg.digest);
          if (!(yield* fs.exists(preservedBaseline)))
            yield* packages.inspect(currentPkg.directory, preservedBaseline);
          const preservedVersion = versionPath(skill.id, currentPkg.digest);
          if (!(yield* fs.exists(preservedVersion)))
            yield* packages.inspect(currentPkg.directory, preservedVersion);
          updatedSkill = {
            ...skill,
            versions: skill.versions.some((version) => version.digest === currentPkg.digest)
              ? skill.versions
              : [...skill.versions, { digest: currentPkg.digest, createdAt: yield* now }],
          };
        }
        const nextWorkKey = yield* random.uuidV4().pipe(Effect.orDie);
        const nextBaseline = baselinePath(skill.id, nextPkg.digest);
        if (!(yield* fs.exists(nextBaseline))) yield* packages.inspect(stagedRoot, nextBaseline);
        const nextVersion = versionPath(skill.id, nextPkg.digest);
        if (!(yield* fs.exists(nextVersion))) yield* packages.inspect(stagedRoot, nextVersion);
        yield* packages.inspect(stagedRoot, path.join(root, "working", skill.id, nextWorkKey));
        const versions = updatedSkill.versions.some((version) => version.digest === nextPkg.digest)
          ? updatedSkill.versions
          : [
              ...updatedSkill.versions,
              {
                digest: nextPkg.digest,
                createdAt: yield* now,
                ...(nextPkg.version ? { label: nextPkg.version } : {}),
              },
            ];
        const availableDigest =
          updatedSkill.availableDigest === nextPkg.digest ? null : updatedSkill.availableDigest;
        const linked = yield* jobLock.withPermits(1)(
          Effect.gen(function* () {
            // Keep the healthy baseline until the switch succeeds so a failed edit rolls back
            // cleanly instead of leaving the skill stuck in pending/applying.
            const { pendingActivation: _pending, ...committedSkill } = updatedSkill;
            const desired: ManagedSkill = {
              ...committedSkill,
              pendingActivation: { digest: nextPkg.digest, workKey: nextWorkKey },
              status: "pending",
              phase: "applying",
            };
            yield* replace(desired);
            const linked = yield* switchActive({
              ...committedSkill,
              activeDigest: nextPkg.digest,
              workKey: nextWorkKey,
            }).pipe(Effect.tapError(() => replace(skill)));
            const failed = linked.bindings.some((binding) => binding.status !== "linked");
            yield* replace({
              ...linked,
              description: nextPkg.description,
              activeDigest: nextPkg.digest,
              workKey: nextWorkKey,
              availableDigest,
              policy: "pinned",
              policyOrigin: "explicit",
              cancelledDigest: null,
              versions,
              status: failed ? "failed" : "ready",
              phase: "prepared",
              failure: failed
                ? "Some targets could not be linked. Resolve conflicts and retry the bindings."
                : null,
              failureReason: failed ? "conflict" : null,
              failureDiagnostics: null,
            });
            const finishedAt = yield* now;
            yield* saveJobs((jobs) =>
              jobs.map((job) =>
                job.skillId === skill.id && job.status === "waiting"
                  ? { ...job, status: "cancelled", finishedAt }
                  : job,
              ),
            );
            return linked;
          }),
        );
        yield* host.refresh(linked.bindings);
        return { digest: nextPkg.digest };
      }).pipe(
        Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
      );
    },
    copyLock.withPermits(1),
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "edit", reason: "io", cause }),
    ),
  );
  const refreshDiscovery = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    const managed = new Set(
      current.skills.flatMap((skill) =>
        skill.bindings.map((target) => path.join(linkPath(skill, target), "SKILL.md")),
      ),
    );
    const result = yield* discovery.scan(
      yield* allTargets,
      yield* host.discovered,
      root,
      managed,
      current.targetSettings?.map((setting) => setting.directory) ?? [],
    );
    yield* Ref.set(
      discoveries,
      result.discovered.map((entry) => withCopiedOrigin(entry, current)),
    );
    yield* Ref.set(populatedTargets, result.populatedDirectories);
    yield* Ref.set(scannedAt, yield* now);
    yield* SubscriptionRef.update(revision, (n) => n + 1);
  });
  const reconcileAllSkills = Effect.fn("SkillManager.reconcileAllSkills")(function* () {
    const current = yield* Ref.get(state);
    const registered = yield* allTargets;
    const activeByDir = new Map<string, SkillTarget>();
    for (const target of registered) {
      if (!activeByDir.has(target.directory)) activeByDir.set(target.directory, target);
    }
    const enabledByDir = new Map<string, SkillTarget>();
    for (const target of registered) {
      if (target.enabled !== false && !enabledByDir.has(target.directory))
        enabledByDir.set(target.directory, target);
    }
    const busy = yield* host.busy.pipe(Effect.orElseSucceed(() => true));
    const touched: SkillTarget[] = [];
    let anyChanged = false;
    const updatedSkills: ManagedSkill[] = [];
    for (const skill of current.skills) {
      if (
        skill.activeDigest === null ||
        skill.status === "removing" ||
        skill.status === "fetching"
      ) {
        updatedSkills.push(skill);
        continue;
      }
      let next = skill;
      let skillChanged = false;
      const canonicalBindings = yield* Effect.forEach(next.bindings, (binding) =>
        canonicalDirectory(binding.directory).pipe(
          Effect.map((directory) => ({ binding, directory })),
        ),
      );
      const refreshedBindings: Array<ManagedSkill["bindings"][number]> = [];
      for (const { binding, directory } of canonicalBindings) {
        const live = activeByDir.get(directory);
        if (next.bindingScope === "all" && !live && !busy) {
          const file = linkPath(next, { ...binding, directory });
          if ((yield* readLink(file)) === activePath(next.id))
            yield* fs.remove(file).pipe(Effect.ignore);
          skillChanged = true;
          continue;
        }
        if (live && (binding.label !== live.label || binding.directory !== directory)) {
          refreshedBindings.push({ ...binding, label: live.label, directory });
          skillChanged = true;
        } else {
          refreshedBindings.push(binding);
        }
      }
      if (skillChanged) next = { ...next, bindings: refreshedBindings };
      if (next.bindingScope === "all") {
        const excluded = new Set(
          yield* Effect.forEach(next.excludedDirectories ?? [], (directory) =>
            canonicalDirectory(directory),
          ),
        );
        const existingDirs = new Set(
          yield* Effect.forEach(next.bindings, (binding) => canonicalDirectory(binding.directory)),
        );
        const toAdd: SkillTarget[] = [];
        for (const [directory, target] of enabledByDir) {
          if (excluded.has(directory) || existingDirs.has(directory)) continue;
          toAdd.push(target);
        }
        if (toAdd.length > 0) {
          const addDirs = new Set(toAdd.map((target) => target.directory));
          const candidate: ManagedSkill = {
            ...next,
            bindings: [
              ...next.bindings,
              ...toAdd.map((target) => ({ ...target, status: "missing" as const })),
            ],
          };
          next = yield* syncBindings(candidate, addDirs);
          touched.push(...toAdd);
          skillChanged = true;
        }
      }
      if (skillChanged) anyChanged = true;
      updatedSkills.push(next);
    }
    if (anyChanged) {
      const latest = yield* Ref.get(state);
      yield* save({
        ...latest,
        skills: latest.skills.map(
          (existing) => updatedSkills.find((entry) => entry.id === existing.id) ?? existing,
        ),
      });
    }
    if (touched.length > 0) yield* host.refresh(touched);
  });
  const configureTarget = Effect.fn("SkillManager.configureTarget")(function* (
    targetId: string,
    nextState: "enabled" | "disabled" | "removed",
  ) {
    const current = yield* Ref.get(state);
    const resolvedTargets = yield* resolveTargets;
    const candidates =
      nextState === "enabled"
        ? [...resolvedTargets.active, ...resolvedTargets.removed]
        : resolvedTargets.active;
    const target = candidates.find((entry) => entry.id === targetId);
    if (!target) return yield* new SkillManagerError({ operation: "target", reason: "not-found" });
    const group = candidates.filter((entry) => entry.directory === target.directory);
    if (nextState === "removed") {
      if (group.some((entry) => entry.id === "directory:shared"))
        return yield* new SkillManagerError({ operation: "target", reason: "conflict" });
      const scanned = yield* discovery.scan(group, yield* host.discovered, root, new Set());
      if (scanned.populatedDirectories.has(target.directory))
        return yield* new SkillManagerError({ operation: "target", reason: "conflict" });
    }
    const affected: Array<{
      skill: ManagedSkill;
      removed: ManagedSkill["bindings"];
      retained: ManagedSkill["bindings"];
    }> = [];
    if (nextState !== "enabled") {
      for (const skill of current.skills) {
        const removed: Array<ManagedSkill["bindings"][number]> = [];
        const retained: Array<ManagedSkill["bindings"][number]> = [];
        for (const binding of skill.bindings) {
          if (
            group.some((entry) => entry.id === binding.id) ||
            (yield* canonicalDirectory(binding.directory)) === target.directory
          )
            removed.push(binding);
          else retained.push(binding);
        }
        if (removed.length) affected.push({ skill, removed, retained });
      }
      if (affected.length && (yield* host.busy))
        return yield* new SkillManagerError({ operation: "target", reason: "busy" });
      for (const entry of affected)
        for (const binding of entry.removed) {
          const file = linkPath(entry.skill, binding);
          // Disabling a location removes owned links while preserving user-owned files.
          if ((yield* readLink(file)) === activePath(entry.skill.id)) yield* fs.remove(file);
        }
    }
    yield* save({
      ...current,
      lastFailure: null,
      lastFailureReason: null,
      lastFailureDiagnostics: null,
      targetSettings: [
        ...(current.targetSettings ?? []).filter(
          (setting) => setting.directory !== target.directory,
        ),
        ...(nextState === "enabled" ? [] : [{ directory: target.directory, state: nextState }]),
      ],
      customTargets:
        nextState === "removed"
          ? current.customTargets.filter((entry) => !group.some((member) => member.id === entry.id))
          : current.customTargets,
      skills: current.skills.map((skill) => {
        const entry = affected.find((item) => item.skill.id === skill.id);
        return entry ? { ...skill, bindings: entry.retained } : skill;
      }),
    });
    yield* host.refresh([...group, ...affected.flatMap((entry) => entry.removed)]);
    if (nextState === "enabled") yield* reconcileAllSkills();
  });
  const inspect = Effect.fn("SkillManager.inspect")(
    function* (input: SkillInspect) {
      if (input.type === "adopt") {
        const description = withCopiedOrigin(
          yield* discovery.describe(input.path),
          yield* Ref.get(state),
        );
        const data = yield* packages.inspect(description.identity);
        return {
          name: data.name,
          description: data.description,
          digest: data.digest,
          candidateDigest: null,
          directory: description.identity,
          ...(description.origin ? { origin: description.origin } : {}),
          external: description.external,
          files: data.files.map((file) => ({
            path: file.path,
            status: "unchanged" as const,
            before: file.text,
            after: file.text,
          })),
          truncated: data.truncated,
        };
      }
      if (input.type === "view") {
        if (input.file !== undefined) {
          const problem = SkillPackages.validateRelativeSkillPath(input.file);
          if (problem)
            return yield* new SkillManagerError({
              operation: "inspect",
              reason: "invalid-package",
              diagnostics: problem,
            });
        }
        let directory: string;
        let external = false;
        let origin: SkillOrigin | undefined;
        if ("id" in input.source) {
          const skill = yield* get(input.source.id);
          if (!skill.activeDigest)
            return yield* new SkillManagerError({ operation: "inspect", reason: "not-found" });
          directory = yield* resolveManagedActiveDirectory(skill, "inspect");
        } else {
          const description = withCopiedOrigin(
            yield* discovery.describe(input.source.path),
            yield* Ref.get(state),
          );
          directory = description.identity;
          external = description.external;
          origin = description.origin;
        }
        const data = yield* packages.inspect(directory);
        if (input.file && !data.files.some((entry) => entry.path === input.file))
          return yield* new SkillManagerError({ operation: "inspect", reason: "not-found" });
        const requestedFile =
          input.file ??
          (data.files.some((entry) => entry.path === "SKILL.md")
            ? "SKILL.md"
            : data.files[0]?.path);
        const selected = requestedFile
          ? yield* packages.readFileText(directory, requestedFile, {
              ...(input.startLine !== undefined ? { startLine: input.startLine } : {}),
              ...(input.maxLines !== undefined ? { maxLines: input.maxLines } : {}),
            })
          : undefined;
        const ranged =
          input.file !== undefined || input.startLine !== undefined || input.maxLines !== undefined;
        return {
          name: data.name,
          description: data.description,
          digest: data.digest,
          candidateDigest: null,
          directory,
          ...(origin ? { origin } : {}),
          external,
          files: data.files.map((file) => ({
            path: file.path,
            status: "unchanged" as const,
            before: "",
            after: file.path === requestedFile ? (selected?.text ?? "") : ranged ? "" : file.text,
          })),
          truncated: selected
            ? ranged
              ? selected.truncated
              : selected.truncated ||
                data.files.some((file) => file.path !== requestedFile && file.truncated)
            : data.truncated,
        };
      }
      const skill = yield* get(input.id);
      const directory = skill.activeDigest
        ? yield* fs.realPath(activePath(skill.id)).pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
      const current = skill.activeDigest
        ? yield* packages.inspect(activePath(skill.id))
        : undefined;
      const candidateDigest =
        skill.availableDigest ??
        (current && current.digest !== skill.activeDigest ? skill.activeDigest : null);
      const candidate = candidateDigest
        ? yield* packages.inspect(yield* packagePath(skill.id, candidateDigest))
        : undefined;
      const before = new Map(current?.files.map((file) => [file.path, file]) ?? []);
      const after = new Map(
        candidate?.files.map((file) => [file.path, file]) ??
          current?.files.map((file) => [file.path, file]) ??
          [],
      );
      return {
        name: skill.name,
        description: skill.description,
        digest: current?.digest ?? candidate?.digest ?? skill.id,
        candidateDigest,
        ...(directory ? { directory } : {}),
        external: false,
        truncated: Boolean(current?.truncated || candidate?.truncated),
        files: [...new Set([...before.keys(), ...after.keys()])].toSorted().map((file) => ({
          path: file,
          status: !before.has(file)
            ? ("added" as const)
            : !after.has(file)
              ? ("removed" as const)
              : before.get(file)?.hash !== after.get(file)?.hash
                ? ("changed" as const)
                : ("unchanged" as const),
          before: before.get(file)?.text ?? "",
          after: after.get(file)?.text ?? "",
        })),
      };
    },
    copyLock.withPermits(1),
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "inspect", reason: "io", cause }),
    ),
  );
  const assertUnmodified = Effect.fn("SkillManager.assertUnmodified")(function* (
    skill: ManagedSkill,
  ) {
    if (!skill.activeDigest) return;
    const actual = yield* packages.inspect(activePath(skill.id));
    if (actual.digest === skill.activeDigest) return;
    const baseline = yield* packagePath(skill.id, skill.activeDigest);
    const original = yield* packages.inspect(baseline);
    if (
      actual.digest !== original.digest ||
      !(yield* packages.matchesDigest(original, skill.activeDigest))
    )
      return yield* new SkillManagerError({ operation: "activate", reason: "local-changes" });
  });
  const activate = Effect.fn("SkillManager.activate")(function* (
    skill: ManagedSkill,
    digest: string,
    allowModified = false,
  ) {
    const jobId = yield* Ref.get(runningJob);
    const cancelled = (yield* Ref.get(state)).jobs?.some(
      (job) => job.id === jobId && job.status === "cancelled",
    );
    if (cancelled || (!allowModified && skill.cancelledDigest === digest)) {
      yield* replace({
        ...skill,
        status: "ready",
        cancelledDigest: digest,
        availableDigest: digest,
      });
      return;
    }
    if (!allowModified) yield* assertUnmodified(skill);
    const candidate = yield* packages.inspect(yield* packagePath(skill.id, digest));
    if (!(yield* packages.matchesDigest(candidate, digest)))
      return yield* new SkillManagerError({ operation: "activate", reason: "candidate-changed" });
    if (yield* host.busy) {
      yield* replace({
        ...skill,
        availableDigest: digest,
        status: "pending",
        phase: "waiting",
        failure: null,
        failureReason: null,
      });
      return;
    }
    if (allowModified && skill.activeDigest) {
      const current = yield* packages.inspect(activePath(skill.id));
      if (current.digest !== skill.activeDigest) {
        const preserved = baselinePath(skill.id, current.digest);
        if (!(yield* fs.exists(preserved))) yield* packages.inspect(current.directory, preserved);
        skill = {
          ...skill,
          versions: [
            ...skill.versions.filter((version) => version.digest !== current.digest),
            { digest: current.digest, createdAt: yield* now },
          ],
        };
      }
    }
    const workKey = yield* random.uuidV4().pipe(Effect.orDie);
    yield* packages.inspect(candidate.directory, path.join(root, "working", skill.id, workKey));
    const linked = yield* jobLock.withPermits(1)(
      Effect.gen(function* () {
        if (
          (yield* Ref.get(state)).jobs?.some(
            (job) => job.id === jobId && job.status === "cancelled",
          )
        ) {
          yield* replace({
            ...skill,
            status: "ready",
            cancelledDigest: digest,
            availableDigest: digest,
          });
          return null;
        }
        // Persist the desired version first so recovery can complete an interrupted link switch.
        const desired: ManagedSkill = {
          ...skill,
          pendingActivation: { digest, workKey },
          availableDigest: digest,
          status: "pending",
          phase: "applying",
          failure: null,
          failureReason: null,
        };
        yield* replace(desired);
        const { pendingActivation: _pending, ...committed } = desired;
        const linked = yield* switchActive({
          ...committed,
          activeDigest: digest,
          workKey,
          availableDigest: null,
        });
        const failed = linked.bindings.some((target) => target.status !== "linked");
        yield* replace({
          ...linked,
          status: failed ? "failed" : "ready",
          phase: "prepared",
          failureReason: failed ? "conflict" : skill.snapshotOnly ? "needs-source" : null,
          failure: failed
            ? "Some targets could not be linked. Resolve conflicts and retry the bindings."
            : null,
        });
        const finishedAt = yield* now;
        yield* saveJobs((jobs) =>
          jobs.map((job) =>
            job.id === jobId
              ? {
                  ...job,
                  status: failed ? "failed" : "completed",
                  reason: failed ? "conflict" : null,
                  finishedAt,
                }
              : job,
          ),
        );
        return linked;
      }),
    );
    if (!linked) return;
    const failed = linked.bindings.some((target) => target.status !== "linked");
    yield* host.refresh(linked.bindings);
    const finishedAt = yield* now;
    yield* saveJobs((jobs) =>
      jobs.map((job) =>
        job.skillId === skill.id && job.status === "waiting"
          ? {
              ...job,
              status: failed ? "failed" : "completed",
              reason: failed ? "conflict" : null,
              finishedAt,
            }
          : job,
      ),
    );
  });
  const fetchPackageForSkill = Effect.fn("SkillManager.fetchPackageForSkill")(function* (
    source: SkillSource,
    skill: ManagedSkill,
    staging: string,
  ) {
    const cacheKey = `${source.id}\0${skill.locator}`;
    const canShareRepo = source.kind !== "local" && skill.locator !== "mt";
    const matchCandidate = (
      candidates: ReadonlyArray<{
        readonly name: string;
        readonly description: string;
        readonly directory: string;
      }>,
    ) => {
      const wanted = skill.requestedSkill || (skill.activeDigest ? skill.name : "");
      if (!wanted) return candidates.length === 1 ? candidates[0] : undefined;
      return candidates.find(
        (candidate) => candidate.name === wanted || path.basename(candidate.directory) === wanted,
      );
    };
    if (canShareRepo) {
      let cached = (yield* Ref.get(batchFetchCache)).get(cacheKey);
      if (!cached) {
        const current = yield* Ref.get(state);
        const queuedSiblings = (current.jobs ?? []).some((job) => {
          if (job.status !== "queued") return false;
          const jobInput = job.input;
          if (jobInput.type !== "check" && jobInput.type !== "update") return false;
          const sibling = current.skills.find((entry) => entry.id === jobInput.id);
          return (
            sibling !== undefined &&
            sibling.id !== skill.id &&
            sibling.sourceId === source.id &&
            sibling.locator === skill.locator
          );
        });
        if (queuedSiblings) {
          const sharedStaging = path.join(
            root,
            "staging",
            yield* random.uuidV4().pipe(Effect.orDie),
          );
          const all = yield* packages
            .fetchAll({ source, locator: skill.locator, staging: sharedStaging })
            .pipe(
              Effect.tapError(() =>
                fs.remove(sharedStaging, { recursive: true, force: true }).pipe(Effect.ignore),
              ),
            );
          cached = { staging: sharedStaging, candidates: all.candidates };
          yield* Ref.update(batchFetchCache, (map) => {
            const next = new Map(map);
            next.set(cacheKey, cached!);
            return next;
          });
        }
      }
      if (cached) {
        const matched = matchCandidate(cached.candidates);
        if (matched) {
          return yield* packages.inspect(matched.directory, path.join(staging, "package"));
        }
      }
    }
    return yield* packages.fetch({
      source,
      locator: skill.locator,
      skill: skill.requestedSkill,
      staging,
    });
  });
  const fetchVersion = Effect.fn("SkillManager.fetchVersion")(function* (
    skill: ManagedSkill,
    apply: boolean,
  ) {
    if (skill.snapshotOnly)
      return yield* new SkillManagerError({ operation: "fetch", reason: "needs-source" });
    const source = (yield* Ref.get(state)).sources.find((entry) => entry.id === skill.sourceId);
    if (!source) return yield* new SkillManagerError({ operation: "fetch", reason: "not-found" });
    yield* replace({
      ...skill,
      status: "fetching",
      phase: "downloading",
      failureReason: null,
      failure: null,
      failureDiagnostics: null,
      checkedAt: yield* now,
    });
    const staging = path.join(root, "staging", yield* random.uuidV4().pipe(Effect.orDie));
    yield* Effect.gen(function* () {
      const fetched = yield* fetchPackageForSkill(source, skill, staging);
      if (skill.activeDigest && fetched.name !== skill.name)
        return yield* new SkillManagerError({ operation: "update", reason: "invalid-package" });
      const destination = versionPath(skill.id, fetched.digest);
      yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
      const baseline = baselinePath(skill.id, fetched.digest);
      if (!(yield* fs.exists(baseline))) yield* packages.inspect(fetched.directory, baseline);
      if (!(yield* fs.exists(destination))) yield* fs.rename(fetched.directory, destination);
      const date = yield* now;
      const next: ManagedSkill = {
        ...skill,
        name: fetched.name,
        description: fetched.description,
        checkedAt: date,
        status: "ready",
        phase: "prepared",
        failure: null,
        failureReason: null,
        failureDiagnostics: null,
        availableDigest: fetched.digest === skill.activeDigest ? null : fetched.digest,
        versions: skill.versions.some((version) => version.digest === fetched.digest)
          ? skill.versions
          : [
              ...skill.versions,
              {
                digest: fetched.digest,
                createdAt: date,
                ...(fetched.version ? { label: fetched.version } : {}),
              },
            ],
      };
      yield* replace(next);
      const needsApply =
        fetched.digest !== skill.activeDigest ||
        skill.status === "pending" ||
        skill.bindings.some((binding) => binding.status !== "linked");
      if (fetched.digest !== skill.activeDigest) yield* assertUnmodified(next);
      if (apply && needsApply) yield* activate(next, fetched.digest);
      else if (!needsApply) {
        const finishedAt = yield* now;
        yield* saveJobs((jobs) =>
          jobs.map((job) =>
            job.skillId === skill.id && job.status === "waiting"
              ? { ...job, status: "completed", finishedAt }
              : job,
          ),
        );
      }
    }).pipe(
      Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
    );
  });
  const remove = Effect.fn("SkillManager.remove")(function* (skill: ManagedSkill) {
    const neverInstalled =
      skill.activeDigest === null &&
      skill.versions.length === 0 &&
      skill.status !== "pending" &&
      !skill.bindings.some((binding) => binding.status === "linked");
    if (!neverInstalled && (yield* host.busy))
      return yield* new SkillManagerError({ operation: "remove", reason: "busy" });
    if (skill.status !== "removing") yield* assertUnmodified(skill);
    yield* replace({ ...skill, status: "removing" });
    if (!neverInstalled) {
      for (const target of skill.bindings) yield* detach(skill, target);
    }
    yield* restoreBackups(skill);
    if (yield* filePresent(activePath(skill.id))) yield* fs.remove(activePath(skill.id));
    yield* fs.remove(path.join(root, "versions", skill.id), { recursive: true, force: true });
    yield* fs.remove(path.join(root, "baselines", skill.id), { recursive: true, force: true });
    yield* fs.remove(path.join(root, "working", skill.id), { recursive: true, force: true });
    const current = yield* Ref.get(state);
    yield* save({ ...current, skills: current.skills.filter((entry) => entry.id !== skill.id) });
    yield* host.refresh(skill.bindings);
  });
  const restoreBackups = Effect.fn("SkillManager.restoreBackups")(function* (skill: ManagedSkill) {
    const restored = new Set<string>();
    for (const entry of skill.backups ?? []) {
      // Restore the earliest original; later replacements remain available in the backup archive.
      if (restored.has(entry.original)) continue;
      restored.add(entry.original);
      if (!(yield* filePresent(entry.backup))) continue;
      if ((yield* readLink(entry.original)) === activePath(skill.id))
        yield* fs.remove(entry.original);
      if (yield* filePresent(entry.original))
        return yield* new SkillManagerError({ operation: "restore", reason: "conflict" });
      yield* fs.rename(entry.backup, entry.original);
    }
  });
  const unmanage = Effect.fn("SkillManager.unmanage")(function* (
    skill: ManagedSkill,
    restore: boolean,
  ) {
    if (yield* host.busy)
      return yield* new SkillManagerError({ operation: "unmanage", reason: "busy" });
    restore = skill.pendingUnmanage?.restore ?? restore;
    const digest =
      skill.pendingUnmanage?.digest ?? (yield* packages.inspect(activePath(skill.id))).digest;
    skill = { ...skill, pendingUnmanage: { restore, digest } };
    yield* replace(skill);
    for (const target of skill.bindings) {
      const file = linkPath(skill, target);
      const existing = yield* readLink(file);
      if (existing !== activePath(skill.id) && (yield* filePresent(file))) {
        const backup = skill.backups?.find((entry) => entry.original === file);
        if (restore && backup && !(yield* filePresent(backup.backup))) continue;
        if ((yield* packages.inspect(file)).digest !== digest)
          return yield* new SkillManagerError({ operation: "unmanage", reason: "conflict" });
      }
    }
    for (const target of skill.bindings) {
      const file = linkPath(skill, target);
      if (restore && skill.backups?.some((entry) => entry.original === file)) continue;
      if ((yield* filePresent(file)) && (yield* readLink(file)) !== activePath(skill.id)) continue;
      if (skill.activeDigest) {
        const temporary = `${file}.t3-preserve-${skill.id}`;
        yield* fs.remove(temporary, { recursive: true, force: true });
        yield* fs.copy(yield* fs.realPath(activePath(skill.id)), temporary);
        if ((yield* readLink(file)) === activePath(skill.id)) yield* fs.remove(file);
        yield* fs.rename(temporary, file);
      }
    }
    if (restore) yield* restoreBackups(skill);
    // Unassigned library versions and original backups remain available after management ends.
    const current = yield* Ref.get(state);
    yield* save({ ...current, skills: current.skills.filter((entry) => entry.id !== skill.id) });
    if (yield* filePresent(activePath(skill.id))) yield* fs.remove(activePath(skill.id));
    yield* host.refresh(skill.bindings);
  });
  const abortAdoption = Effect.fn("SkillManager.abortAdoption")(function* (skill: ManagedSkill) {
    yield* restoreBackups(skill);
    const current = yield* Ref.get(state);
    yield* save({ ...current, skills: current.skills.filter((entry) => entry.id !== skill.id) });
  });
  const adopt = Effect.fn("SkillManager.adopt")(function* (
    input: Extract<SkillAction, { type: "adopt" }>,
  ) {
    const description = withCopiedOrigin(
      yield* discovery.describe(input.path),
      yield* Ref.get(state),
    );
    if (description.external)
      return yield* new SkillManagerError({ operation: "adopt", reason: "external" });
    const current = yield* Ref.get(state);
    const existing = current.skills.find((skill) => skill.adoptedFrom === description.identity);
    if (existing && (input.mode !== "takeover" || existing.bindings.length))
      return yield* new SkillManagerError({ operation: "adopt", reason: "conflict" });
    if (input.mode === "takeover" && (yield* host.busy))
      return yield* new SkillManagerError({ operation: "adopt", reason: "busy" });
    const data = yield* packages.inspect(description.identity);
    if (data.digest !== input.digest)
      return yield* new SkillManagerError({ operation: "adopt", reason: "candidate-changed" });
    if (existing && existing.activeDigest !== data.digest)
      return yield* new SkillManagerError({ operation: "adopt", reason: "candidate-changed" });
    const id = (yield* Ref.get(runningJob)) ?? (yield* random.uuidV4().pipe(Effect.orDie));
    const registered = yield* allTargets;
    const targets = yield* selectedTargets(registered, input.targetIds);
    const bindingScope = input.bindingScope;
    const excludedDirectories =
      bindingScope === "all"
        ? [
            ...new Set(
              registered
                .filter(
                  (target) =>
                    target.enabled !== false &&
                    !targets.some((selected) => selected.directory === target.directory),
                )
                .map((target) => target.directory),
            ),
          ]
        : [];
    const requestedOrigin = input.origin ?? description.origin;
    const source = current.sources.find(
      (entry) => entry.id === (existing?.sourceId ?? requestedOrigin?.sourceId ?? "local"),
    );
    if (!source) return yield* new SkillManagerError({ operation: "adopt", reason: "not-found" });
    const backups: Array<{ original: string; backup: string }> = [];
    const bindings: Array<ManagedSkill["bindings"][number]> = [];
    for (const target of targets) {
      const discovered = (yield* Ref.get(discoveries)).find(
        (entry) => entry.identity === description.identity,
      );
      const originalPath = discovered?.paths?.find(
        (file) => path.dirname(path.dirname(file)) === target.directory,
      );
      const entryName = originalPath ? path.basename(path.dirname(originalPath)) : data.name;
      const file = path.join(target.directory, entryName);
      if (yield* filePresent(file)) {
        const existingLink = yield* readLink(file);
        if (
          current.skills.some(
            (other) => other.id !== existing?.id && existingLink === activePath(other.id),
          )
        )
          return yield* new SkillManagerError({ operation: "adopt", reason: "conflict" });
        if (
          input.mode !== "takeover" ||
          ((yield* fs.realPath(file)) !== description.identity &&
            (yield* packages.inspect(file)).digest !== data.digest)
        )
          return yield* new SkillManagerError({ operation: "adopt", reason: "conflict" });
        if (!existing)
          backups.push({
            original: file,
            backup: path.join(root, "backups", id, String(backups.length)),
          });
      }
      bindings.push({ ...target, entryName, status: "missing" });
    }
    const locator = existing?.locator ?? requestedOrigin?.locator ?? description.identity;
    const localSource =
      source.kind === "local"
        ? yield* fs.realPath(locator).pipe(Effect.orElseSucceed(() => locator))
        : null;
    const snapshotOnly =
      input.mode === "takeover" &&
      localSource !== null &&
      (localSource === description.identity || localSource.startsWith(root + path.sep));
    if (existing) {
      const jobId = yield* Ref.get(runningJob);
      yield* saveJobs((jobs) =>
        jobs.map((job) =>
          job.id === jobId
            ? { ...job, skillId: existing.id, beforeDigest: existing.activeDigest }
            : job,
        ),
      );
      yield* activate({ ...existing, bindings, snapshotOnly }, data.digest);
      return;
    }
    yield* packages.inspect(description.identity, versionPath(id, data.digest));
    yield* packages.inspect(description.identity, baselinePath(id, data.digest));
    const skill: ManagedSkill = {
      id,
      name: data.name,
      description: data.description,
      sourceId: source.id,
      sourceLabel: source.label,
      locator,
      requestedSkill: requestedOrigin?.skill ?? "",
      activeDigest: null,
      availableDigest: data.digest,
      versions: [
        {
          digest: data.digest,
          createdAt: yield* now,
          ...(data.version ? { label: data.version } : {}),
        },
      ],
      bindings,
      ...(bindingScope ? { bindingScope } : {}),
      ...(excludedDirectories.length ? { excludedDirectories } : {}),
      policy: input.policy ?? "automatic",
      policyOrigin: input.policy ? "explicit" : "default",
      status: "pending",
      failure: null,
      failureReason: snapshotOnly ? "needs-source" : null,
      checkedAt: yield* now,
      snapshotOnly,
      adoptedFrom: description.identity,
      backups,
      adoptionState: "preparing",
    };
    if (input.mode === "takeover" && (yield* host.busy))
      return yield* new SkillManagerError({ operation: "adopt", reason: "busy" });
    yield* replace(skill);
    yield* Effect.gen(function* () {
      for (const entry of backups) {
        yield* fs.makeDirectory(path.dirname(entry.backup), { recursive: true });
        yield* fs.rename(entry.original, entry.backup);
      }
      yield* activate(skill, data.digest);
      if (input.mode === "takeover" && !(yield* get(id)).activeDigest)
        return yield* new SkillManagerError({ operation: "adopt", reason: "busy" });
      yield* replace({ ...(yield* get(id)), adoptionState: "complete" });
    }).pipe(Effect.tapError(() => abortAdoption(skill)));
  });
  const commitCopiedOrigin = Effect.fn("SkillManager.commitCopiedOrigin")(function* (
    input: Extract<SkillAction, { type: "copy" }>,
    directory: string,
  ) {
    const current = yield* Ref.get(state);
    const copiedDirectory = path.join(directory, input.name);
    const origin = portableCopyOrigin(input.origin);
    let source =
      origin &&
      current.sources.find(
        (entry) => entry.kind === origin.source.kind && entry.registry === origin.source.registry,
      );
    if (origin && !source) {
      source = {
        ...origin.source,
        id: current.sources.some((entry) => entry.id === origin.source.id)
          ? yield* random.uuidV4().pipe(Effect.orDie)
          : origin.source.id,
        executable: origin.source.kind === "mtskills" ? "mtskills" : "",
      };
    }
    yield* save({
      ...current,
      sources:
        source && !current.sources.some((entry) => entry.id === source.id)
          ? [...current.sources, source]
          : current.sources,
      copiedOrigins: [
        ...(current.copiedOrigins ?? []).filter((entry) => entry.directory !== copiedDirectory),
        ...(origin && source
          ? [
              {
                directory: copiedDirectory,
                origin: {
                  sourceId: source.id,
                  locator: origin.locator,
                  skill: origin.skill,
                  evidence: path.join(copiedDirectory, "SKILL.md"),
                },
              },
            ]
          : []),
      ],
    });
  });
  const applyCopy = Effect.fn("SkillManager.applyCopy")(function* (
    input: Extract<SkillAction, { type: "copy" }>,
  ) {
    if (yield* host.busy)
      return yield* new SkillManagerError({ operation: "copy", reason: "busy" });
    const { directory } = yield* copies.preview({
      directory: input.directory,
      names: [input.name],
    });
    const beforeCopy = yield* Ref.get(state);
    yield* save({
      ...beforeCopy,
      skills: beforeCopy.skills.map((skill) => ({
        ...skill,
        bindings: skill.bindings.filter(
          (binding) =>
            !(
              path.resolve(binding.directory) === directory &&
              (binding.entryName ?? skill.name) === input.name
            ),
        ),
      })),
    });
    yield* copies
      .apply(input, commitCopiedOrigin(input, directory))
      .pipe(Effect.tapError(() => save(beforeCopy)));
    yield* refreshDiscovery;
    yield* host.refresh(yield* allTargets);
  }, copyLock.withPermits(1));
  const execute = Effect.fn("SkillManager.execute")(function* (input: SkillAction) {
    const current = yield* Ref.get(state);
    if (["install", "check", "update", "source.prepare", "source.check"].includes(input.type)) {
      const sourceId =
        "sourceId" in input
          ? input.sourceId
          : "id" in input
            ? current.skills.find((skill) => skill.id === input.id)?.sourceId
            : undefined;
      const source = current.sources.find((source) => source.id === sourceId);
      if (
        source?.kind === "mtskills" &&
        (!source.enabled || !(yield* settings.getSettings).meituanIntegrationEnabled)
      )
        return yield* new SkillManagerError({ operation: input.type, reason: "source-disabled" });
    }
    yield* save({
      ...current,
      lastFailure: null,
      lastFailureReason: null,
      lastFailureDiagnostics: null,
    });
    switch (input.type) {
      case "copy":
        yield* applyCopy(input);
        return;
      case "edit":
        yield* applyEdit(input);
        return;
      case "refresh":
        yield* reconcileAllSkills();
        yield* refreshDiscovery;
        return;
      case "source.check": {
        const source = current.sources.find((entry) => entry.id === input.sourceId);
        if (!source)
          return yield* new SkillManagerError({ operation: "source.check", reason: "not-found" });
        const result = yield* packages.diagnose(source).pipe(Effect.result);
        const health = {
          checkedAt: yield* now,
          reason: result._tag === "Failure" ? result.failure.reason : null,
          detail:
            result._tag === "Failure"
              ? (result.failure.diagnostics ?? result.failure.message)
              : source.kind === "local"
                ? "Local storage is available."
                : "Installer is available. Authentication and package access are checked during download.",
        };
        yield* save({
          ...current,
          sources: current.sources.map((entry) =>
            entry.id === source.id ? { ...entry, health } : entry,
          ),
        });
        if (result._tag === "Failure") return yield* result.failure;
        return;
      }
      case "source.prepare": {
        const source = current.sources.find((entry) => entry.id === input.sourceId);
        if (!source)
          return yield* new SkillManagerError({ operation: "prepare", reason: "not-found" });
        const executable = yield* packages.prepare(source);
        yield* save({
          ...current,
          lastFailure: null,
          sources: current.sources.map((entry) =>
            entry.id === source.id ? { ...entry, executable } : entry,
          ),
        });
        return;
      }
      case "source.remove": {
        const copiedOrigins = yield* Effect.filter(current.copiedOrigins ?? [], (entry) =>
          fs.exists(path.join(entry.directory, "SKILL.md")),
        );
        if (
          current.skills.some((skill) => skill.sourceId === input.sourceId) ||
          copiedOrigins.some((entry) => entry.origin.sourceId === input.sourceId)
        )
          return yield* new SkillManagerError({ operation: "source", reason: "conflict" });
        yield* save({
          ...current,
          lastFailure: null,
          copiedOrigins,
          sources: current.sources.filter((source) => source.id !== input.sourceId),
        });
        return;
      }
      case "target.remove": {
        yield* configureTarget(input.targetId, "removed");
        return;
      }
      case "target.configure": {
        yield* configureTarget(input.targetId, input.enabled ? "enabled" : "disabled");
        return;
      }
      case "source.save": {
        if (input.source.registry && !/^https?:\/\//.test(input.source.registry))
          return yield* new SkillManagerError({ operation: "source", reason: "invalid-package" });
        const existing = current.sources.find((source) => source.id === input.source.id);
        if (
          existing &&
          existing.kind !== input.source.kind &&
          current.skills.some((skill) => skill.sourceId === existing.id)
        )
          return yield* new SkillManagerError({ operation: "source", reason: "conflict" });
        yield* save({
          ...current,
          lastFailure: null,
          sources: [
            ...current.sources.filter((source) => source.id !== input.source.id),
            input.source,
          ],
        });
        return;
      }
      case "target.save": {
        if (!path.isAbsolute(input.target.directory))
          return yield* new SkillManagerError({ operation: "target", reason: "invalid-package" });
        const directory = yield* canonicalDirectory(input.target.directory);
        const bindings = current.skills
          .flatMap((skill) => skill.bindings)
          .filter((binding) => binding.id === input.target.id);
        if (
          (yield* Effect.forEach(bindings, (binding) =>
            canonicalDirectory(binding.directory),
          )).some((existing) => existing !== directory)
        )
          return yield* new SkillManagerError({ operation: "target", reason: "conflict" });
        yield* save({
          ...current,
          lastFailure: null,
          targetSettings: (current.targetSettings ?? []).filter(
            (setting) => setting.directory !== directory,
          ),
          customTargets: [
            ...current.customTargets.filter((target) => target.id !== input.target.id),
            { ...input.target, directory },
          ],
        });
        yield* reconcileAllSkills();
        return;
      }
      case "adopt":
        yield* adopt(input);
        return;
      case "install": {
        const source = current.sources.find((entry) => entry.id === input.sourceId);
        if (!source)
          return yield* new SkillManagerError({ operation: "install", reason: "not-found" });
        if (!source.enabled)
          return yield* new SkillManagerError({ operation: "install", reason: "source-disabled" });
        const existing = current.skills.find(
          (entry) =>
            entry.sourceId === source.id &&
            entry.locator === input.locator &&
            entry.requestedSkill === input.skill,
        );
        if (existing)
          return yield* new SkillManagerError({ operation: "install", reason: "conflict" });
        const registered = yield* allTargets;
        const targets = yield* selectedTargets(registered, input.targetIds);
        const bindingScope = input.bindingScope;
        const excludedDirectories =
          bindingScope === "all"
            ? [
                ...new Set(
                  registered
                    .filter(
                      (target) =>
                        target.enabled !== false &&
                        !targets.some((selected) => selected.directory === target.directory),
                    )
                    .map((target) => target.directory),
                ),
              ]
            : [];
        const id = (yield* Ref.get(runningJob)) ?? (yield* random.uuidV4().pipe(Effect.orDie));
        const sourceLabel =
          source.id === "community" &&
          (/^https:\/\/github\.com\//.test(input.locator) ||
            /^[\w.-]+\/[\w.-]+(?:@.*)?$/.test(input.locator))
            ? "GitHub"
            : source.label;
        const baseSkill: ManagedSkill = {
          id,
          name: id,
          description: "",
          sourceId: source.id,
          sourceLabel,
          locator: input.locator,
          requestedSkill: input.skill,
          versions: [],
          activeDigest: null,
          availableDigest: null,
          bindings: targets.map((target) => ({ ...target, status: "missing" })),
          ...(bindingScope ? { bindingScope } : {}),
          ...(excludedDirectories.length ? { excludedDirectories } : {}),
          policy: input.policy ?? "automatic",
          policyOrigin: input.policy ? "explicit" : "default",
          status: "fetching",
          failure: null,
          checkedAt: null,
        };
        const staging = path.join(root, "staging", yield* random.uuidV4().pipe(Effect.orDie));
        yield* Effect.gen(function* () {
          const fetched = yield* packages
            .fetch({
              source,
              locator: input.locator,
              skill: input.skill,
              staging,
            })
            .pipe(
              Effect.tapError((cause) =>
                isSkillManagerError(cause) &&
                cause.reason === "select-skill" &&
                cause.choices?.length
                  ? replace({
                      ...baseSkill,
                      status: "failed",
                      failure: cause.message,
                      failureReason: cause.reason,
                      choices: cause.choices,
                    })
                  : Effect.void,
              ),
            );
          const destination = versionPath(baseSkill.id, fetched.digest);
          yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
          const baseline = baselinePath(baseSkill.id, fetched.digest);
          if (!(yield* fs.exists(baseline))) yield* packages.inspect(fetched.directory, baseline);
          if (!(yield* fs.exists(destination))) yield* fs.rename(fetched.directory, destination);
          const date = yield* now;
          const next: ManagedSkill = {
            ...baseSkill,
            name: fetched.name,
            description: fetched.description,
            checkedAt: date,
            status: "ready",
            phase: "prepared",
            failure: null,
            failureReason: null,
            failureDiagnostics: null,
            availableDigest: fetched.digest,
            versions: [
              {
                digest: fetched.digest,
                createdAt: date,
                ...(fetched.version ? { label: fetched.version } : {}),
              },
            ],
          };
          yield* replace(next);
          yield* activate(next, fetched.digest);
        }).pipe(
          Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
        );
        return;
      }
      default: {
        const skill = yield* get(input.id);
        const runningJobValue = yield* Ref.get(runningJob);
        switch (input.type) {
          case "cancel":
            yield* replace({
              ...skill,
              status: "ready",
              phase: "prepared",
              cancelledDigest: skill.availableDigest,
              failure: null,
              failureReason: null,
            });
            break;
          case "policy": {
            const clearedNeedsSource =
              (input.policy === "pinned" || input.policy === "manual") &&
              skill.failureReason === "needs-source";
            yield* replace({
              ...skill,
              policy: input.policy,
              policyOrigin: "explicit",
              cancelledDigest: null,
              status:
                input.policy !== "automatic" && skill.status === "pending"
                  ? "ready"
                  : clearedNeedsSource && skill.status === "failed" && skill.activeDigest
                    ? "ready"
                    : skill.status,
              ...(clearedNeedsSource ? { failure: null, failureReason: null } : {}),
            });
            if (input.policy !== "automatic") {
              const finishedAt = yield* now;
              yield* saveJobs((jobs) =>
                jobs.map((job) =>
                  job.skillId === skill.id && job.status === "waiting"
                    ? { ...job, status: "cancelled", finishedAt }
                    : job,
                ),
              );
            }
            break;
          }
          case "select":
            yield* fetchVersion({ ...skill, requestedSkill: input.skill, choices: [] }, true);
            break;
          case "origin": {
            const source = current.sources.find((entry) => entry.id === input.sourceId);
            if (!source)
              return yield* new SkillManagerError({ operation: "origin", reason: "not-found" });
            if (source.kind === "local") {
              const real = yield* fs.realPath(input.locator);
              if (real.startsWith(root + path.sep))
                return yield* new SkillManagerError({
                  operation: "origin",
                  reason: "needs-source",
                });
            }
            const hasUnlinkedBindings = skill.bindings.some(
              (binding) => binding.status !== "linked",
            );
            const hasNonOriginFailureReason =
              skill.failureReason === "conflict" ||
              skill.failureReason === "local-changes" ||
              skill.failureReason === "target-disabled";
            const preserveNonOriginFailure = hasUnlinkedBindings || hasNonOriginFailureReason;
            const canRecoverReady =
              skill.status === "pending" ||
              (skill.status === "failed" &&
                skill.activeDigest !== null &&
                !preserveNonOriginFailure);
            const restoreBindingConflict = hasUnlinkedBindings && !hasNonOriginFailureReason;
            yield* replace({
              ...skill,
              sourceId: source.id,
              sourceLabel: source.label,
              locator: input.locator,
              requestedSkill: input.skill,
              snapshotOnly: false,
              checkedAt: null,
              availableDigest: null,
              choices: [],
              ...(canRecoverReady
                ? {
                    status: "ready",
                    phase: "prepared",
                    failure: null,
                    failureReason: null,
                    failureDiagnostics: null,
                  }
                : restoreBindingConflict
                  ? {
                      failure:
                        "Some targets could not be linked. Resolve conflicts and retry the bindings.",
                      failureReason: "conflict",
                      failureDiagnostics: null,
                    }
                  : !preserveNonOriginFailure && skill.status !== "failed"
                    ? { failure: null, failureReason: null, failureDiagnostics: null }
                    : {}),
              cancelledDigest: null,
            });
            if (skill.status === "pending") {
              const finishedAt = yield* now;
              yield* saveJobs((jobs) =>
                jobs.map((job) =>
                  job.skillId === skill.id && job.status === "waiting"
                    ? {
                        ...job,
                        status: "cancelled",
                        finishedAt,
                        afterDigest: job.beforeDigest ?? null,
                      }
                    : job,
                ),
              );
            }
            break;
          }
          case "resolve": {
            if (!skill.activeDigest)
              return yield* new SkillManagerError({ operation: "resolve", reason: "not-found" });
            if (input.resolution === "upstream") {
              if ((skill.availableDigest ?? skill.activeDigest) !== input.digest)
                return yield* new SkillManagerError({
                  operation: "resolve",
                  reason: "candidate-changed",
                });
              if (yield* host.busy) {
                yield* replace({
                  ...skill,
                  availableDigest: input.digest,
                  status: "pending",
                  phase: "waiting",
                  failure: null,
                  failureReason: null,
                });
                return yield* new SkillManagerError({ operation: "resolve", reason: "busy" });
              }
              yield* activate(skill, input.digest, true);
            } else {
              const preserved = yield* packages.inspect(activePath(skill.id));
              if (preserved.digest !== input.digest)
                return yield* new SkillManagerError({
                  operation: "resolve",
                  reason: "candidate-changed",
                });
              const dest = baselinePath(skill.id, preserved.digest);
              if (!(yield* fs.exists(dest))) yield* packages.inspect(preserved.directory, dest);
              const next = {
                ...skill,
                policy: "pinned" as const,
                policyOrigin: "explicit" as const,
                versions: [
                  ...skill.versions.filter((version) => version.digest !== preserved.digest),
                  { digest: preserved.digest, createdAt: yield* now },
                ],
              };
              if (yield* host.busy) {
                yield* replace({
                  ...next,
                  availableDigest: preserved.digest,
                  status: "pending",
                  phase: "waiting",
                  failure: null,
                  failureReason: null,
                });
                return yield* new SkillManagerError({ operation: "resolve", reason: "busy" });
              }
              yield* activate(next, preserved.digest, true);
            }
            break;
          }
          case "unmanage":
            yield* unmanage(skill, input.restore);
            break;
          case "check":
            yield* fetchVersion(skill, skill.policy === "automatic");
            break;
          case "update": {
            const scheduled =
              current.jobs?.find((job) => job.id === runningJobValue)?.origin === "schedule";
            if (
              scheduled &&
              ((input.digest && input.digest !== skill.availableDigest) ||
                (skill.status !== "pending" &&
                  (skill.policy !== "automatic" ||
                    (input.digest &&
                      (skill.status !== "ready" ||
                        input.digest === skill.cancelledDigest ||
                        !current.sources.some(
                          (source) => source.id === skill.sourceId && source.enabled,
                        ))))))
            ) {
              yield* saveJobs((jobs) =>
                jobs.map((job) =>
                  job.id === runningJobValue ? { ...job, status: "cancelled" } : job,
                ),
              );
              break;
            }
            if (skill.policy === "pinned")
              return yield* new SkillManagerError({ operation: "update", reason: "pinned" });
            if (input.digest && input.digest !== skill.availableDigest)
              return yield* new SkillManagerError({
                operation: "update",
                reason: "candidate-changed",
              });
            if (scheduled && !input.digest && skill.status !== "pending")
              yield* fetchVersion(skill, true);
            else if (skill.availableDigest)
              yield* activate(
                scheduled ? skill : { ...skill, cancelledDigest: null },
                skill.availableDigest,
              );
            else if (skill.status === "pending" && skill.activeDigest)
              yield* activate(skill, skill.activeDigest);
            else yield* fetchVersion(skill, true);
            break;
          }
          case "rollback": {
            if (!skill.versions.some((version) => version.digest === input.digest))
              return yield* new SkillManagerError({ operation: "rollback", reason: "not-found" });
            yield* activate(
              { ...skill, policy: "pinned", policyOrigin: "explicit", cancelledDigest: null },
              input.digest,
            );
            break;
          }
          case "remove":
            yield* remove(skill);
            break;
          case "configure": {
            const change = input.locationChange;
            const registered = yield* allTargets;
            const scopeOnly =
              !change && input.targetIds === undefined && input.bindingScope !== undefined;
            const previousBindings = yield* Effect.forEach(skill.bindings, (binding) =>
              canonicalDirectory(binding.directory).pipe(
                Effect.map((directory) => ({ binding, directory })),
              ),
            );
            const previousDirSet = new Set(previousBindings.map((entry) => entry.directory));
            const targets = scopeOnly
              ? input.bindingScope === "all"
                ? [
                    ...new Map(
                      registered
                        .filter(
                          (target) =>
                            target.enabled !== false && !previousDirSet.has(target.directory),
                        )
                        .map((target) => [target.directory, target] as const),
                    ).values(),
                  ]
                : []
              : yield* change
                  ? selectedTargets(registered, change.directories, "directory")
                  : selectedTargets(registered, input.targetIds ?? []);
            const selectedDirectories = new Set(targets.map((target) => target.directory));
            const retainedBindings =
              change || scopeOnly
                ? previousBindings
                    .filter(({ directory }) => !selectedDirectories.has(directory))
                    .map(({ binding }) => binding)
                : [];
            if (!scopeOnly) {
              for (const { binding, directory } of previousBindings)
                if (
                  change
                    ? change.mode === "remove" && selectedDirectories.has(directory)
                    : !selectedDirectories.has(directory)
                ) {
                  const file = linkPath(skill, { ...binding, directory });
                  if ((yield* readLink(file)) === activePath(skill.id)) yield* fs.remove(file);
                }
            }
            const nextBindingScope = input.bindingScope ?? skill.bindingScope;
            const nextExcludedDirectories = (() => {
              if (nextBindingScope !== "all") return [];
              if (scopeOnly) return [];
              if (change) {
                const nextSet = new Set(skill.excludedDirectories ?? []);
                for (const directory of selectedDirectories) {
                  if (change.mode === "remove") nextSet.add(directory);
                  else nextSet.delete(directory);
                }
                return [...nextSet];
              }
              return [
                ...new Set(
                  registered
                    .filter(
                      (target) =>
                        target.enabled !== false && !selectedDirectories.has(target.directory),
                    )
                    .map((target) => target.directory),
                ),
              ];
            })();
            const previousResult = current.jobs?.findLast(
              (job) =>
                job.skillId === skill.id && (job.status === "completed" || job.status === "failed"),
            );
            const recovered =
              skill.activeDigest &&
              (skill.failureReason === "target-disabled" ||
                (skill.failureReason === "needs-source" &&
                  !change &&
                  (input.policy === "pinned" || input.policy === "manual")) ||
                (skill.failureReason === "conflict" &&
                  retainedBindings.every((binding) => binding.status === "linked")) ||
                (previousResult?.status === "failed" &&
                  previousResult.input.type === "configure" &&
                  previousResult.reason === skill.failureReason &&
                  ["not-found", "busy", "io", "interrupted"].includes(skill.failureReason ?? "")));
            const next: ManagedSkill = {
              ...skill,
              ...(input.policy !== undefined
                ? { policy: input.policy, policyOrigin: "explicit" as const }
                : {}),
              ...(nextBindingScope !== undefined ? { bindingScope: nextBindingScope } : {}),
              excludedDirectories: nextExcludedDirectories,
              status: recovered && skill.status !== "pending" ? ("ready" as const) : skill.status,
              bindings: [
                ...retainedBindings,
                ...(change?.mode === "remove"
                  ? []
                  : targets.map((target) => ({
                      ...previousBindings.find((entry) => entry.directory === target.directory)
                        ?.binding,
                      ...target,
                      status: "missing" as const,
                    }))),
              ],
            };
            yield* replace(next);
            const linked =
              skill.activeDigest && change?.mode !== "remove" && (!scopeOnly || targets.length > 0)
                ? yield* syncBindings(next, change || scopeOnly ? selectedDirectories : undefined)
                : next;
            const failed =
              Boolean(skill.activeDigest) &&
              linked.bindings
                .slice(retainedBindings.length)
                .some((binding) => binding.status !== "linked");
            yield* replace({
              ...linked,
              status: next.status === "pending" ? "pending" : failed ? "failed" : next.status,
              failure: failed
                ? "Some targets could not be linked. Resolve conflicts and retry the bindings."
                : recovered
                  ? null
                  : skill.failure,
              failureReason: failed ? "conflict" : recovered ? null : (skill.failureReason ?? null),
              failureDiagnostics: recovered ? null : (skill.failureDiagnostics ?? null),
            });
            yield* host.refresh(
              change || scopeOnly
                ? registered.filter((target) => selectedDirectories.has(target.directory))
                : [...skill.bindings, ...linked.bindings],
            );
            break;
          }
        }
      }
    }
  });
  const process = Effect.fn("SkillManager.process")(function* (id: string) {
    const job = yield* jobLock.withPermits(1)(
      Effect.gen(function* () {
        const queued = (yield* Ref.get(state)).jobs?.find((entry) => entry.id === id);
        if (!queued || queued.status !== "queued") return;
        yield* saveJobs((jobs) =>
          jobs.map((entry) => (entry.id === id ? { ...entry, status: "running" } : entry)),
        );
        return queued;
      }),
    );
    if (!job) return;
    const input = job.input;
    const skillId =
      "id" in input
        ? input.id
        : input.type === "install" || input.type === "adopt"
          ? id
          : undefined;
    const before = skillId
      ? (yield* Ref.get(state)).skills.find((skill) => skill.id === skillId)?.activeDigest
      : undefined;
    yield* Ref.set(runningJob, id);
    yield* Ref.set(operation, input.type);
    yield* saveJobs((jobs) =>
      jobs.map((entry) =>
        entry.id === id
          ? {
              ...entry,
              status: "running",
              ...(skillId ? { skillId } : {}),
              beforeDigest: before ?? null,
            }
          : entry,
      ),
    );
    yield* execute(input).pipe(
      Effect.matchEffect({
        onFailure: Effect.fn("SkillManager.recordFailure")(function* (cause) {
          const error = isSkillManagerError(cause)
            ? cause
            : new SkillManagerError({ operation: input.type, reason: "io", cause });
          // A rejected edit leaves the healthy skill intact; only the job and its caller fail.
          if (input.type === "edit") {
            const current = yield* Ref.get(state);
            yield* save({
              ...current,
              lastFailure: error.message,
              lastFailureReason: error.reason,
              lastFailureDiagnostics: error.diagnostics ?? null,
            });
            const finishedAt = yield* now;
            yield* saveJobs((jobs) =>
              jobs.map((entry) =>
                entry.id === id
                  ? {
                      ...entry,
                      input: compactJobInput(input),
                      status: "failed",
                      reason: error.reason,
                      ...(error.diagnostics ? { diagnostics: error.diagnostics } : {}),
                      finishedAt,
                    }
                  : entry,
              ),
            );
            const waiter = (yield* Ref.get(editWaiters)).get(id);
            if (waiter) yield* Deferred.fail(waiter, error);
            return;
          }
          if (
            (input.type === "copy" ||
              input.type === "resolve" ||
              (input.type === "adopt" && input.mode === "takeover")) &&
            error.reason === "busy"
          ) {
            yield* saveJobs((jobs) =>
              jobs.map((entry) =>
                entry.id === id
                  ? { ...entry, status: "waiting", finishedAt: null, reason: null }
                  : entry,
              ),
            );
            return;
          }
          const current = yield* Ref.get(state);
          const failedId = current.jobs?.find((entry) => entry.id === id)?.skillId ?? skillId;
          const attemptedAt = yield* now;
          yield* save({
            ...current,
            lastFailure: error.message,
            lastFailureReason: error.reason,
            lastFailureDiagnostics: error.diagnostics ?? null,
            skills: current.skills.map((skill) =>
              skill.id === failedId
                ? {
                    ...skill,
                    status:
                      error.reason === "busy" || error.reason === "pinned"
                        ? skill.status
                        : "failed",
                    failure: error.message,
                    failureReason: error.reason,
                    failureDiagnostics: error.diagnostics ?? null,
                    choices: error.choices ?? skill.choices ?? [],
                    lastAttemptAt: attemptedAt,
                  }
                : skill,
            ),
          });
          const finishedAt = yield* now;
          yield* saveJobs((jobs) =>
            jobs.map((entry) =>
              entry.id === id
                ? {
                    ...entry,
                    status: "failed",
                    reason: error.reason,
                    ...(error.diagnostics ? { diagnostics: error.diagnostics } : {}),
                    finishedAt,
                  }
                : entry,
            ),
          );
        }),
        onSuccess: Effect.fn("SkillManager.recordSuccess")(function* () {
          const completed = yield* Ref.get(state);
          const resultingId = completed.jobs?.find((entry) => entry.id === id)?.skillId ?? skillId;
          const resultingSkill = resultingId
            ? completed.skills.find((skill) => skill.id === resultingId)
            : undefined;
          const change = input.type === "configure" ? input.locationChange : undefined;
          const changeDirectories = change
            ? new Set(
                yield* Effect.forEach(change.directories, (directory) =>
                  canonicalDirectory(directory),
                ),
              )
            : undefined;
          const failed =
            input.type === "configure"
              ? change
                ? change.mode === "add" &&
                  Boolean(resultingSkill?.activeDigest) &&
                  (yield* Effect.forEach(resultingSkill?.bindings ?? [], (binding) =>
                    canonicalDirectory(binding.directory).pipe(
                      Effect.map(
                        (directory) =>
                          (changeDirectories?.has(directory) ?? false) &&
                          binding.status !== "linked",
                      ),
                    ),
                  )).some(Boolean)
                : resultingSkill?.failureReason === "conflict"
              : resultingSkill?.status === "failed";
          const waiting = input.type !== "configure" && resultingSkill?.status === "pending";
          const after =
            input.type === "configure" || input.type === "edit"
              ? resultingSkill?.activeDigest
              : (resultingSkill?.availableDigest ?? resultingSkill?.activeDigest);
          const finishedAt = yield* now;
          yield* saveJobs((jobs) =>
            jobs.map((entry) =>
              entry.id === id
                ? {
                    ...entry,
                    input: compactJobInput(input),
                    status:
                      entry.status === "cancelled"
                        ? "cancelled"
                        : failed
                          ? "failed"
                          : waiting
                            ? "waiting"
                            : "completed",
                    reason:
                      failed && entry.status !== "cancelled"
                        ? (resultingSkill?.failureReason ?? "io")
                        : entry.reason,
                    finishedAt: waiting && entry.status !== "cancelled" ? null : finishedAt,
                    afterDigest:
                      (entry.status === "cancelled" ? entry.beforeDigest : after) ?? null,
                  }
                : entry,
            ),
          );
          if (input.type === "edit") {
            const waiter = (yield* Ref.get(editWaiters)).get(id);
            if (waiter) {
              if (failed)
                yield* Deferred.fail(
                  waiter,
                  new SkillManagerError({
                    operation: "edit",
                    reason: resultingSkill?.failureReason ?? "conflict",
                    diagnostics: `Edited files were saved as ${resultingSkill?.activeDigest ?? "a new version"}, but not all target links could be updated. Resolve the conflicts and retry.`,
                  }),
                );
              else if (resultingSkill?.activeDigest)
                yield* Deferred.succeed(waiter, { digest: resultingSkill.activeDigest });
              else
                yield* Deferred.fail(
                  waiter,
                  new SkillManagerError({ operation: "edit", reason: "not-found" }),
                );
            }
          }
        }),
      }),
      Effect.ensuring(
        Ref.set(operation, null).pipe(
          Effect.andThen(Ref.set(runningJob, null)),
          Effect.andThen(
            Effect.gen(function* () {
              const cache = yield* Ref.get(batchFetchCache);
              if (cache.size === 0) return;
              const current = yield* Ref.get(state);
              const activeKeys = new Set<string>();
              for (const pending of current.jobs ?? []) {
                if (pending.status !== "queued" && pending.status !== "running") continue;
                const pendingInput = pending.input;
                if (pendingInput.type !== "check" && pendingInput.type !== "update") continue;
                const entry = current.skills.find((skill) => skill.id === pendingInput.id);
                if (entry) activeKeys.add(`${entry.sourceId}\0${entry.locator}`);
              }
              const stale: Array<{ key: string; staging: string }> = [];
              for (const [key, entry] of cache) {
                if (!activeKeys.has(key)) stale.push({ key, staging: entry.staging });
              }
              if (stale.length === 0) return;
              yield* Ref.update(batchFetchCache, (map) => {
                const next = new Map(map);
                for (const item of stale) next.delete(item.key);
                return next;
              });
              for (const item of stale) {
                yield* fs
                  .remove(item.staging, { recursive: true, force: true })
                  .pipe(Effect.ignore);
              }
            }).pipe(Effect.ignore),
          ),
          Effect.andThen(SubscriptionRef.update(revision, (n) => n + 1)),
        ),
      ),
      // Never leave an edit caller waiting if the job exits without recording a terminal state.
      Effect.ensuring(
        Effect.gen(function* () {
          const waiter = (yield* Ref.get(editWaiters)).get(id);
          if (!waiter) return;
          yield* Ref.update(editWaiters, (waiters) => {
            const next = new Map(waiters);
            next.delete(id);
            return next;
          });
          yield* Deferred.fail(
            waiter,
            new SkillManagerError({ operation: "edit", reason: "interrupted" }),
          ).pipe(Effect.ignore);
        }).pipe(Effect.ignore),
      ),
    );
    if (
      [
        "install",
        "adopt",
        "remove",
        "unmanage",
        "configure",
        "target.save",
        "target.remove",
        "target.configure",
      ].includes(input.type)
    )
      yield* refreshDiscovery;
  });
  const worker = yield* makeDrainableWorker(process);
  const enqueue = Effect.fn("SkillManager.enqueue")(
    function* (input: SkillMutation, origin: SkillJob["origin"] = "user") {
      yield* jobLock.withPermits(1)(
        Effect.gen(function* () {
          const operations = input.type === "batch" ? input.operations : [input];
          for (const action of operations) {
            if (action.type === "edit") yield* validateEditInput(action);
          }
          const seen = new Set<string>();
          for (let action of operations) {
            if (seen.has(actionKey(action))) continue;
            seen.add(actionKey(action));
            if (action.type === "cancel") {
              const adoptionId = action.id;
              const adoption = (yield* Ref.get(state)).jobs?.find(
                (job) =>
                  job.id === adoptionId &&
                  job.input.type === "adopt" &&
                  (job.status === "queued" || job.status === "waiting"),
              );
              if (adoption) {
                const finishedAt = yield* now;
                yield* saveJobs((jobs) =>
                  jobs.map((job) =>
                    job.id === adoption.id ? { ...job, status: "cancelled", finishedAt } : job,
                  ),
                );
                const skill = (yield* Ref.get(state)).skills.find(
                  (entry) => entry.id === adoption.skillId,
                );
                if (!skill) continue;
                action = { type: "cancel", id: skill.id };
              }
              const skillId = action.id;
              const finishedAt = yield* now;
              yield* saveJobs((jobs) =>
                jobs.map((job) =>
                  (job.status === "queued" ||
                    job.status === "running" ||
                    job.status === "waiting") &&
                  "id" in job.input &&
                  job.input.id === skillId &&
                  ["update", "check", "rollback", "resolve"].includes(job.input.type)
                    ? { ...job, status: "cancelled", finishedAt }
                    : job,
                ),
              );
            }
            const current = yield* Ref.get(state);
            const key = actionKey(action);
            if (
              current.jobs?.some(
                (job) =>
                  (job.status === "queued" ||
                    job.status === "running" ||
                    (job.status === "waiting" &&
                      (job.input.type === "adopt" ||
                        job.input.type === "copy" ||
                        job.input.type === "resolve"))) &&
                  actionKey(job.input) === key,
              )
            )
              continue;
            const job: SkillJob = {
              id: yield* random.uuidV4().pipe(Effect.orDie),
              input: action,
              origin,
              status: "queued",
              createdAt: yield* now,
              finishedAt: null,
              reason: null,
            };
            yield* saveJobs((jobs) => [...jobs, job]);
            yield* worker.enqueue(job.id);
          }
        }),
      );
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "queue", reason: "io", cause }),
    ),
  );
  const startup = yield* Ref.get(state);
  for (const skill of startup.skills) {
    const policyOriginMissing = !skill.policyOrigin;
    const normalized: ManagedSkill = policyOriginMissing
      ? { ...skill, policyOrigin: "legacy" }
      : skill;
    if (normalized.adoptionState === "preparing") {
      const restored = yield* abortAdoption(normalized).pipe(Effect.result);
      if (restored._tag === "Failure")
        yield* replace({
          ...normalized,
          status: "failed",
          failureReason: "conflict",
          failure: skillFailureMessage("conflict"),
        });
      else if (
        policyOriginMissing &&
        (yield* Ref.get(state)).skills.some((entry) => entry.id === normalized.id)
      )
        yield* replace(normalized);
    } else if (normalized.pendingUnmanage) {
      if (policyOriginMissing) yield* replace(normalized);
      yield* enqueue(
        { type: "unmanage", id: normalized.id, restore: normalized.pendingUnmanage.restore },
        "recovery",
      );
    } else if (normalized.pendingActivation && !(yield* host.busy)) {
      const { pendingActivation, ...previous } = normalized;
      const linked = yield* switchActive({
        ...previous,
        activeDigest: pendingActivation.digest,
        workKey: pendingActivation.workKey,
        availableDigest: null,
      }).pipe(Effect.result);
      if (linked._tag === "Success")
        yield* replace({
          ...linked.success,
          status: linked.success.bindings.some((binding) => binding.status !== "linked")
            ? "failed"
            : "ready",
          phase: "prepared",
        });
      else
        yield* replace({
          ...normalized,
          status: "failed",
          failureReason: "interrupted",
          failure: skillFailureMessage("interrupted"),
        });
    } else if (normalized.status === "removing") {
      if (policyOriginMissing) yield* replace(normalized);
      yield* enqueue({ type: "remove", id: normalized.id }, "recovery");
    } else if (normalized.status === "fetching")
      yield* replace({
        ...normalized,
        status: "failed",
        failure: skillFailureMessage("interrupted"),
        failureReason: "interrupted",
      });
    else if (normalized.activeDigest && !(yield* host.busy)) {
      const result = yield* switchActive(normalized).pipe(Effect.result);
      if (result._tag === "Success") {
        const linked = result.success;
        const failed = linked.bindings.some((binding) => binding.status !== "linked");
        const updated: ManagedSkill = {
          ...linked,
          policyOrigin: linked.policyOrigin ?? "legacy",
          status:
            linked.availableDigest && linked.status === "pending"
              ? "pending"
              : failed
                ? "failed"
                : linked.status === "pending"
                  ? "ready"
                  : linked.failureReason === "conflict"
                    ? "ready"
                    : linked.status,
          failure: failed
            ? skillFailureMessage("conflict")
            : linked.failureReason === "conflict"
              ? null
              : linked.failure,
          failureReason: failed
            ? "conflict"
            : linked.failureReason === "conflict"
              ? null
              : (linked.failureReason ?? null),
        };
        const persisted =
          (yield* Ref.get(state)).skills.find((entry) => entry.id === normalized.id) ?? skill;
        if (!NodeUtil.isDeepStrictEqual(persisted, updated)) yield* replace(updated);
      } else if (policyOriginMissing) {
        const persisted = (yield* Ref.get(state)).skills.find(
          (entry) => entry.id === normalized.id,
        );
        if (!persisted?.policyOrigin) yield* replace(normalized);
      }
    } else if (policyOriginMissing) yield* replace(normalized);
  }
  if (!(yield* host.busy)) {
    yield* reconcileAllSkills().pipe(
      Effect.catch((cause) => Effect.logWarning("Skill startup reconcile failed", cause)),
    );
  }
  for (const job of (yield* Ref.get(state)).jobs ?? []) {
    if (job.status !== "running" || job.input.type !== "copy") continue;
    const input = job.input;
    const target = path.join(input.directory, input.name);
    const stat = yield* fs.lstat(target).pipe(Effect.option);
    if (stat._tag === "None" || stat.value.type !== "Directory") continue;
    const matches = yield* packages.inspect(target).pipe(
      Effect.flatMap((pkg) => packages.matchesDigest(pkg, input.digest)),
      Effect.orElseSucceed(() => false),
    );
    if (matches) yield* commitCopiedOrigin(input, input.directory);
  }
  const recoveredAt = yield* now;
  yield* saveJobs((jobs) =>
    jobs.map((job) =>
      job.status === "running"
        ? {
            ...job,
            input: compactJobInput(job.input),
            status: "failed",
            reason: "interrupted",
            finishedAt: recoveredAt,
          }
        : job,
    ),
  );
  for (const job of (yield* Ref.get(state)).jobs ?? [])
    if (job.status === "queued") yield* worker.enqueue(job.id);
  const tick = Effect.gen(function* () {
    const busy = yield* host.busy;
    if (!busy) {
      yield* jobLock.withPermits(1)(
        Effect.gen(function* () {
          const catalog = yield* Ref.get(state);
          const staleWaitingIds = new Set<string>();
          const waiting: SkillJob[] = [];
          for (const job of catalog.jobs ?? []) {
            if (job.status !== "waiting") continue;
            if (
              (job.input.type === "copy" ||
                (job.input.type === "adopt" && job.input.mode === "takeover")) &&
              !catalog.skills.some((skill) => skill.id === job.skillId)
            ) {
              waiting.push(job);
            } else if (job.input.type === "resolve") {
              const skill = catalog.skills.find((entry) => entry.id === job.skillId);
              if (skill && (skill.status === "pending" || skill.failureReason === "local-changes"))
                waiting.push(job);
              else staleWaitingIds.add(job.id);
            }
          }
          if (staleWaitingIds.size || waiting.length) {
            const requeueIds = new Set(waiting.map((job) => job.id));
            const finishedAt = yield* now;
            yield* saveJobs((jobs) =>
              jobs.map((job) =>
                staleWaitingIds.has(job.id)
                  ? { ...job, status: "cancelled", finishedAt }
                  : requeueIds.has(job.id)
                    ? { ...job, status: "queued", finishedAt: null }
                    : job,
              ),
            );
            for (const job of waiting) yield* worker.enqueue(job.id);
          }
        }),
      );
      const gcSnapshot = yield* Ref.get(state);
      const idleForGc =
        (yield* Ref.get(runningJob)) === null &&
        !(gcSnapshot.jobs ?? []).some((job) => job.status === "queued" || job.status === "running");
      const gcTime = yield* Clock.currentTimeMillis;
      const lastGc = yield* Ref.get(lastGcAt);
      const gcDue =
        (yield* Ref.get(gcDirty)) ||
        lastGc === null ||
        gcTime - lastGc >= STORAGE_GC_FALLBACK_INTERVAL_MS;
      if (idleForGc && gcDue) {
        // Clear before collecting so mutations racing the GC re-mark it dirty.
        yield* Ref.set(gcDirty, false);
        const gcResult = yield* storageGc.collect({ root, skills: gcSnapshot.skills }).pipe(
          Effect.orElseSucceed(() => ({
            removedWorking: 0,
            removedVersions: 0,
            removedStaging: 0,
            trimmedVersions: new Map<string, ManagedSkill["versions"]>(),
          })),
        );
        yield* Ref.set(lastGcAt, gcTime);
        if (gcResult.trimmedVersions.size > 0) {
          const latest = yield* Ref.get(state);
          yield* save(
            {
              ...latest,
              skills: latest.skills.map((skill) => {
                const trimmed = gcResult.trimmedVersions.get(skill.id);
                return trimmed ? { ...skill, versions: trimmed } : skill;
              }),
            },
            { markGcDirty: false },
          );
        }
      }
    }
    const current = yield* Ref.get(state);
    const time = yield* Clock.currentTimeMillis;
    const meituanEnabled = (yield* settings.getSettings).meituanIntegrationEnabled;
    for (const skill of current.skills) {
      if (skill.status === "pending" && skill.availableDigest) {
        const hasPendingResolve = (current.jobs ?? []).some(
          (job) =>
            job.skillId === skill.id &&
            job.input.type === "resolve" &&
            (job.status === "queued" || job.status === "running" || job.status === "waiting"),
        );
        if (!hasPendingResolve && !(yield* host.busy))
          yield* enqueue(
            skill.policy === "pinned"
              ? { type: "rollback", id: skill.id, digest: skill.availableDigest }
              : { type: "update", id: skill.id, digest: skill.availableDigest },
            "schedule",
          );
        continue;
      }
      const source = current.sources.find((entry) => entry.id === skill.sourceId);
      if (
        skill.snapshotOnly ||
        (source?.kind === "mtskills" && (!meituanEnabled || !source.enabled))
      )
        continue;
      if (
        (skill.policy === "automatic" || skill.policy === "notify") &&
        skill.activeDigest !== null &&
        skill.status !== "fetching" &&
        source?.enabled &&
        time -
          Math.max(
            skill.checkedAt ? Date.parse(skill.checkedAt) : 0,
            skill.lastAttemptAt ? Date.parse(skill.lastAttemptAt) : 0,
          ) >=
          24 * 60 * 60 * 1000
      ) {
        yield* enqueue(
          { type: skill.policy === "automatic" ? "update" : "check", id: skill.id },
          "schedule",
        );
      } else if (
        skill.policy === "automatic" &&
        skill.status === "ready" &&
        skill.availableDigest &&
        skill.availableDigest !== skill.cancelledDigest &&
        source?.enabled &&
        !(yield* host.busy)
      ) {
        yield* enqueue({ type: "update", id: skill.id, digest: skill.availableDigest }, "schedule");
      }
    }
  }).pipe(Effect.catch((cause) => Effect.logWarning("Skill update scheduling failed", cause)));
  const settingsChanges = yield* settings.subscribeChanges;
  const knownHostTargets = yield* Ref.make(
    yield* hostTargetSummary.pipe(
      Effect.orElseSucceed(() => ({ directories: new Set<string>(), signature: "" })),
    ),
  );
  yield* settingsChanges.pipe(
    Stream.runForEach(() =>
      Effect.gen(function* () {
        const previous = yield* Ref.get(knownHostTargets);
        const next = yield* hostTargetSummary;
        if (next.signature === previous.signature) return;
        yield* Ref.set(knownHostTargets, next);
        const newlyAdded = [...next.directories].filter((dir) => !previous.directories.has(dir));
        if (newlyAdded.length) {
          const current = yield* Ref.get(state);
          if (
            current.targetSettings?.some(
              (setting) => setting.state === "removed" && newlyAdded.includes(setting.directory),
            )
          ) {
            yield* save({
              ...current,
              targetSettings: (current.targetSettings ?? []).filter(
                (setting) =>
                  !(setting.state === "removed" && newlyAdded.includes(setting.directory)),
              ),
            });
          }
        }
        yield* reconcileAllSkills();
        yield* refreshDiscovery;
      }).pipe(Effect.catch((cause) => Effect.logWarning("Skill target sync failed", cause))),
    ),
    Effect.forkScoped,
  );
  yield* refreshDiscovery;
  yield* tick.pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.forkScoped);
  const snapshot = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    const populated = yield* Ref.get(populatedTargets);
    const { active: targets, removed: removedTargets } = yield* resolveTargets;
    const directories = new Map(
      yield* Effect.forEach(
        new Set(
          current.skills.flatMap((skill) => skill.bindings.map((binding) => binding.directory)),
        ),
        (directory) =>
          canonicalDirectory(directory).pipe(
            Effect.map((canonical) => [directory, canonical] as const),
          ),
      ),
    );
    return {
      ...current,
      incrementalLocationChanges: true,
      ...(current.jobs && {
        jobs: current.jobs.map((job) => {
          // Edit jobs carry whole file bodies until they finish; never echo those on the wire.
          const compacted = compactJobInput(job.input);
          if (compacted.type !== "configure")
            return compacted === job.input ? job : { ...job, input: compacted };
          const input = compacted;
          if (!input.locationChange && input.policy !== undefined && input.targetIds !== undefined)
            return job;
          const directories = input.locationChange?.directories;
          const skill = current.skills.find((entry) => entry.id === input.id);
          // Older clients decode location and scope jobs as full configure requests in the history.
          return {
            ...job,
            input: {
              ...input,
              policy: input.policy ?? skill?.policy ?? "automatic",
              targetIds:
                input.targetIds ??
                (directories
                  ? targets
                      .filter((target) => directories.includes(target.directory))
                      .map((target) => target.id)
                  : (skill?.bindings.map((binding) => binding.id) ?? [])),
            },
          };
        }),
      }),
      skills: current.skills.map((skill) => {
        skill = {
          ...skill,
          bindings: skill.bindings.map((binding) => ({
            ...binding,
            directory: directories.get(binding.directory) ?? binding.directory,
          })),
        };
        if (skill.failureReason === "needs-source") {
          skill = {
            ...skill,
            failureReason: null,
            failure: null,
            status: skill.status === "failed" && skill.activeDigest ? "ready" : skill.status,
          };
        }
        if (!skill.failureReason && (skill.policy === "automatic" || skill.policy === "notify")) {
          if (skill.snapshotOnly) return { ...skill, failureReason: "needs-source" as const };
          if (current.sources.some((source) => source.id === skill.sourceId && !source.enabled))
            return { ...skill, failureReason: "source-disabled" as const };
        }
        return skill;
      }),
      operation: yield* Ref.get(operation),
      targets: targets.map((target) => ({
        ...target,
        hasSkills: populated.has(target.directory),
      })),
      ...(removedTargets.length ? { removedTargets } : {}),
      discovered: yield* Ref.get(discoveries),
      scannedAt: (yield* Ref.get(scannedAt)) ?? (yield* now),
    };
  }).pipe(
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "snapshot", reason: "io", cause }),
    ),
  );
  return SkillManager.of({
    exportSkill: Effect.fn("SkillManager.exportSkill")(
      function* (input: SkillCopySource) {
        const current = yield* Ref.get(state);
        const managed = "id" in input ? yield* get(input.id) : undefined;
        const directory = managed
          ? activePath(managed.id)
          : "path" in input && path.basename(input.path) === "SKILL.md"
            ? path.dirname(input.path)
            : "path" in input
              ? input.path
              : "";
        let origin =
          managed && !managed.snapshotOnly
            ? {
                sourceId: managed.sourceId,
                locator: managed.locator,
                skill: managed.requestedSkill,
              }
            : undefined;
        if ("path" in input) {
          const description = withCopiedOrigin(yield* discovery.describe(input.path), current);
          if (description.external)
            return yield* new SkillManagerError({ operation: "copy", reason: "external" });
          origin = description.origin;
        }
        const source = current.sources.find((entry) => entry.id === origin?.sourceId);
        const pkg = yield* copies.exportPackage(directory);
        return {
          ...pkg,
          // Local source paths are private to the exporting machine and break updates elsewhere.
          ...(origin && source && source.kind !== "local"
            ? {
                origin: {
                  source: {
                    id: source.id,
                    label: source.label,
                    kind: source.kind,
                    enabled: source.enabled,
                    registry: source.registry,
                  },
                  locator: origin.locator,
                  skill: origin.skill,
                },
              }
            : {}),
        };
      },
      copyLock.withPermits(1),
      Effect.mapError((cause) =>
        isSkillManagerError(cause)
          ? cause
          : new SkillManagerError({ operation: "copy", reason: "io", cause }),
      ),
    ),
    previewCopy: Effect.fn("SkillManager.previewCopy")(
      copies.preview,
      Effect.mapError((cause) =>
        isSkillManagerError(cause)
          ? cause
          : new SkillManagerError({ operation: "copy", reason: "io", cause }),
      ),
    ),
    copy: Effect.fn("SkillManager.copy")(
      function* (input: SkillCopyInput) {
        const preview = yield* copies.preview({
          directory: input.directory,
          names: [input.package.name],
        });
        const workKey = yield* random.uuidV4().pipe(Effect.orDie);
        yield* copies.stage(input.package, workKey);
        const origin = portableCopyOrigin(input.package.origin);
        yield* enqueue({
          type: "copy",
          name: input.package.name,
          directory: preview.directory,
          digest: input.package.digest,
          workKey,
          ...(origin ? { origin } : {}),
        }).pipe(Effect.onError(() => copies.discard(workKey).pipe(Effect.ignore)));
      },
      Effect.mapError((cause) =>
        isSkillManagerError(cause)
          ? cause
          : new SkillManagerError({ operation: "copy", reason: "io", cause }),
      ),
    ),
    mutate: enqueue,
    edit: Effect.fn("SkillManager.edit")(
      function* (input: SkillEditAction) {
        // Reject statically invalid edits before they reach job history.
        yield* validateEditInput(input);
        const deferred = yield* Deferred.make<{ readonly digest: string }, SkillManagerError>();
        const jobId = yield* random.uuidV4().pipe(Effect.orDie);
        yield* jobLock.withPermits(1)(
          Effect.gen(function* () {
            const job: SkillJob = {
              id: jobId,
              input,
              origin: "user",
              status: "queued",
              createdAt: yield* now,
              finishedAt: null,
              reason: null,
            };
            yield* Ref.update(editWaiters, (waiters) => {
              const next = new Map(waiters);
              next.set(jobId, deferred);
              return next;
            });
            yield* saveJobs((jobs) => [...jobs, job]);
            yield* worker.enqueue(jobId);
          }),
        );
        return yield* Deferred.await(deferred).pipe(
          Effect.ensuring(
            Ref.update(editWaiters, (waiters) => {
              const next = new Map(waiters);
              next.delete(jobId);
              return next;
            }),
          ),
        );
      },
      Effect.mapError((cause) =>
        isSkillManagerError(cause)
          ? cause
          : new SkillManagerError({ operation: "edit", reason: "io", cause }),
      ),
    ),
    inspect,
    tick,
    snapshot,
    meituanSource: SubscriptionRef.changes(revision).pipe(
      Stream.mapEffect(() => Ref.get(state)),
      Stream.map((catalog) =>
        catalog.sources.find((source) => source.enabled && source.kind === "mtskills"),
      ),
      Stream.changesWith(Object.is),
    ),
    changes: SubscriptionRef.changes(revision).pipe(Stream.mapEffect(() => snapshot)),
    drain: worker.drain,
  });
});
export const layer = Layer.effect(SkillManager, make);
