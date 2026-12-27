// oxlint-disable effecttsgo/node-builtin-import -- Atomic same-directory replacement with exclusive creation and inode verification.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import {
  AI_MEMORY_MAX_BYTES,
  AiMemoryError,
  type AiMemoryDocument,
  type AiMemoryEntry,
  type AiMemoryListInput,
  type AiMemoryListResult,
  type AiMemoryReadInput,
  type AiMemoryWriteInput,
  type AiMemoryDeleteInput,
  type AiMemoryDeleteResult,
} from "@t3tools/contracts/aiMemory";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Project from "../project/ProjectService.ts";
import * as Config from "../config.ts";
import { children, readBounded, regularFile } from "../provider/providerFiles.ts";

type Operation<I, O> = (input: I) => Effect.Effect<O, AiMemoryError>;
export class AiMemoryService extends Context.Service<
  AiMemoryService,
  {
    readonly list: Operation<typeof AiMemoryListInput.Type, typeof AiMemoryListResult.Type>;
    readonly read: Operation<typeof AiMemoryReadInput.Type, AiMemoryDocument>;
    readonly write: Operation<typeof AiMemoryWriteInput.Type, AiMemoryDocument>;
    readonly delete: Operation<typeof AiMemoryDeleteInput.Type, typeof AiMemoryDeleteResult.Type>;
  }
>()("t3/aiMemory/AiMemoryService") {}

type Candidate = Pick<AiMemoryEntry, "filePath" | "source" | "projectPath" | "scope" | "id">;
type Workspace = { id: string; workspaceRoot: string };
const conflict = () =>
  new AiMemoryError({ message: "Memory changed on disk. Reload before saving or deleting." });
const isMemoryError = Schema.is(AiMemoryError);
const failure = (cause: unknown) =>
  isMemoryError(cause)
    ? cause
    : new AiMemoryError({ message: "Memory file unavailable. Refresh and try again." });

async function discover(
  home: string,
  state: string,
  projects: readonly Workspace[],
  projectId?: string,
) {
  const found = new Map<string, Candidate>();
  const add = (
    filePath: string,
    source: Candidate["source"],
    projectPath: string | null = null,
  ) => {
    const id = NodeCrypto.createHash("sha256").update(filePath).digest("hex");
    if (!found.has(id))
      found.set(id, {
        filePath,
        id,
        source,
        projectPath,
        scope: source === "project" || source === "claude" ? "project" : "global",
      });
  };
  const pending = [NodePath.join(home, ".codex/memories")];
  for (let i = 0; i < 128 && pending.length && found.size < 512; i++) {
    const dir = pending.pop()!;
    for (const file of await children(dir, false)) if (file.endsWith(".md")) add(file, "codex");
    pending.push(...(await children(dir, true, 128)));
  }
  const selected = projects.filter((p) => !projectId || p.id === projectId);
  for (const dir of await children(NodePath.join(home, ".claude/projects"), true, 256)) {
    const match = selected.find(
      (p) => p.workspaceRoot.replace(/[^a-zA-Z0-9]/g, "-") === NodePath.basename(dir),
    );
    if (projectId && !match) continue;
    if (found.size >= 1024) break;
    for (const file of await children(NodePath.join(dir, "memory"), false, 128))
      if (file.endsWith(".md")) add(file, "claude", match?.workspaceRoot ?? null);
  }
  for (const instance of await children(NodePath.join(state, "providers/antigravity"), true, 16)) {
    for (const dir of await children(NodePath.join(instance, "antigravity-acp/brain"), true, 128)) {
      if (found.size >= 1536) break;
      for (const file of await children(dir, false, 64))
        if (
          ["walkthrough.md", "task.md", "implementation_plan.md"].includes(NodePath.basename(file))
        )
          add(file, "antigravity");
    }
  }
  for (const project of selected.slice(0, 256)) {
    for (const name of ["CLAUDE.md", "AGENTS.md", "GEMINI.md", ".cursorrules"])
      add(NodePath.join(project.workspaceRoot, name), "project", project.workspaceRoot);
  }
  return found;
}

async function document(candidate: Candidate, preview = false) {
  const { info, text } = await readBounded(
    candidate.filePath,
    preview ? 1024 : AI_MEMORY_MAX_BYTES,
  );
  if (!preview && info.size > AI_MEMORY_MAX_BYTES)
    throw new AiMemoryError({ message: "Memory exceeds 512 KiB." });
  const entry: AiMemoryEntry = {
    ...candidate,
    title: NodePath.basename(candidate.filePath),
    updatedAt: info.mtime.toISOString(),
    editable: candidate.source !== "antigravity" && info.size <= AI_MEMORY_MAX_BYTES,
    sizeBytes: info.size,
    preview: text.trim().slice(0, 240),
  };
  return { entry, content: text, mtimeMs: info.mtimeMs };
}

async function change(
  candidate: Candidate,
  input: typeof AiMemoryWriteInput.Type | typeof AiMemoryDeleteInput.Type,
) {
  const file = candidate.filePath;
  if (candidate.source === "antigravity")
    throw new AiMemoryError({ message: "Provider artifacts are read-only." });
  const original = await regularFile(file);
  const verify = async () => {
    const info = await regularFile(file);
    if (
      info.mtimeMs !== input.expectedMtimeMs ||
      info.size > AI_MEMORY_MAX_BYTES ||
      info.dev !== original.dev ||
      info.ino !== original.ino ||
      info.ctimeMs !== original.ctimeMs
    )
      throw conflict();
  };
  await verify();
  if (!("content" in input)) {
    await NodeFSP.unlink(file);
    return;
  }
  if (Buffer.byteLength(input.content) > AI_MEMORY_MAX_BYTES)
    throw new AiMemoryError({ message: "Memory exceeds 512 KiB." });
  const temp = NodePath.join(NodePath.dirname(file), "." + NodeCrypto.randomUUID() + ".tmp");
  const handle = await NodeFSP.open(temp, "wx", original.mode & 0o777);
  try {
    try {
      await handle.writeFile(input.content);
    } finally {
      await handle.close();
    }
    await verify();
    await NodeFSP.rename(temp, file);
  } finally {
    await NodeFSP.unlink(temp).catch(() => undefined);
  }
}

const make = Effect.gen(function* () {
  const home = yield* HostProcess.HomeDirectory;
  const { stateDir } = yield* Config.ServerConfig;
  const projects = yield* Project.ProjectService;
  const lock = yield* Semaphore.make(1);
  const inventory = Effect.fn("AiMemoryService.discover")(function* (projectId?: string) {
    const roots = yield* projects.listShells().pipe(Effect.mapError(failure));
    return yield* Effect.tryPromise({
      try: () => discover(home, stateDir, roots, projectId),
      catch: failure,
    });
  });
  const lookup = Effect.fn("AiMemoryService.lookup")(function* (id: string) {
    const candidate = (yield* inventory()).get(id);
    if (!candidate) return yield* failure(null);
    return candidate;
  });
  return AiMemoryService.of({
    list: Effect.fn("AiMemoryService.list")(function* ({ projectId }) {
      const candidates = yield* inventory(projectId);
      const entries = yield* Effect.forEach(
        candidates.values(),
        (c) =>
          Effect.promise(() =>
            document(c, true)
              .then((d) => d.entry)
              .catch(() => null),
          ),
        { concurrency: 8 },
      );
      return {
        entries: entries
          .filter((e) => e !== null)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, 500),
      };
    }),
    read: Effect.fn("AiMemoryService.read")(function* ({ id }) {
      const c = yield* lookup(id);
      return yield* Effect.tryPromise({ try: () => document(c), catch: failure });
    }),
    write: Effect.fn("AiMemoryService.write")(function* (input) {
      const c = yield* lookup(input.id);
      return yield* Effect.tryPromise({
        try: async () => {
          await change(c, input);
          return document(c);
        },
        catch: failure,
      });
    }, lock.withPermits(1)),
    delete: Effect.fn("AiMemoryService.delete")(function* (input) {
      const c = yield* lookup(input.id);
      yield* Effect.tryPromise({ try: () => change(c, input), catch: failure });
      return { id: input.id };
    }, lock.withPermits(1)),
  });
});
export const layer = Layer.effect(AiMemoryService, make);
