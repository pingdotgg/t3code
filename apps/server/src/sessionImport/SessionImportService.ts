// Inspired by stablyai/orca (MIT) https://github.com/stablyai/orca
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  SessionImportError,
  type SessionImportListInput,
  type SessionImportListResult,
  type SessionImportInput,
  type SessionImportResult,
} from "@t3tools/contracts/sessionImport";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizeProjectPathForComparison as normalize } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ThreadImport from "../orchestration-v2/ThreadImportService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Native from "../project/AgentSessionImporter.ts";
import * as Project from "../project/ProjectService.ts";
import { scanSessions } from "./sessionFiles.ts";

export class SessionImportService extends Context.Service<
  SessionImportService,
  {
    readonly list: (
      input: typeof SessionImportListInput.Type,
    ) => Effect.Effect<typeof SessionImportListResult.Type, SessionImportError>;
    readonly import: (
      input: typeof SessionImportInput.Type,
    ) => Effect.Effect<typeof SessionImportResult.Type, SessionImportError>;
  }
>()("t3/sessionImport/SessionImportService") {}

const failed = () =>
  new SessionImportError({ message: "Could not load session or project. Refresh and try again." });
const make = Effect.gen(function* () {
  const home = yield* HostProcess.HomeDirectory;
  const projects = yield* Project.ProjectService;
  const threads = yield* Threads.ThreadManagementService;
  const importer = yield* ThreadImport.ThreadImportService;
  const native = yield* Native.AgentSessionImporter;
  const crypto = yield* Digest.Digest;
  const path = yield* Path.Path;
  const find = Effect.fn("SessionImportService.find")(function* (
    input: typeof SessionImportListInput.Type,
    wanted?: string,
  ) {
    const shells = yield* projects.listShells().pipe(Effect.mapError(failed));
    const roots = shells.map(({ id, title, workspaceRoot }) => ({ id, title, workspaceRoot }));
    const results = yield* Effect.tryPromise({
      try: () => scanSessions(home, input.provider, wanted),
      catch: failed,
    });
    const selected = results
      .filter(
        (s) =>
          !input.projectId ||
          roots.some(
            (p) => p.id === input.projectId && normalize(p.workspaceRoot) === normalize(s.cwd),
          ),
      )
      .slice(0, input.limit ?? 100);
    const rows = yield* Effect.forEach(
      selected,
      (s) =>
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make(
            s.provider === "claude" ? "claudeAgent" : s.provider,
          );
          const source = {
            environmentId: EnvironmentId.make("external-cli"),
            threadId: ThreadId.make(s.sessionId),
            handoffId: s.provider,
          };
          const threadId = yield* ThreadImport.importedThreadId(crypto, source);
          const nativeId = ThreadId.make(`import:${driver}:${s.sessionId}`);
          return { s, driver, source, threadId, nativeId };
        }),
      { concurrency: 8 },
    );
    const existing = rows.length
      ? yield* threads
          .getThreadLinkMetadata(rows.flatMap((r) => [r.threadId, r.nativeId]))
          .pipe(Effect.mapError(failed))
      : {};
    return {
      roots,
      rows: rows.map((r) => ({
        ...r,
        existingId: existing[r.threadId] ? r.threadId : existing[r.nativeId] ? r.nativeId : null,
      })),
    };
  });
  return SessionImportService.of({
    list: Effect.fn("SessionImportService.list")(function* (input) {
      const { roots, rows } = yield* find(input);
      const sessions = rows.map(({ s, existingId }) => {
        const { messages, truncated, ...summary } = s;
        const projectName =
          roots.find((p) => normalize(p.workspaceRoot) === normalize(s.cwd))?.title ??
          path.basename(s.cwd);
        return {
          ...summary,
          id: s.provider + ":" + s.sessionId,
          projectName,
          alreadyImportedThreadId: existingId,
          previewText: messages.at(-1)?.text.slice(0, 240) ?? "",
          truncated,
        };
      });
      return { sessions, projects: roots };
    }),
    import: Effect.fn("SessionImportService.import")(function* (input) {
      const { roots, rows } = yield* find({ provider: input.provider }, input.sessionId);
      const row = rows[0];
      if (!row) return yield* failed();
      const { s, driver, nativeId, existingId, source } = row;
      if (existingId) {
        const existing = yield* threads.getThreadShell(existingId).pipe(Effect.mapError(failed));
        if (!existing) return yield* failed();
        return { threadId: existingId, projectId: existing.projectId, created: false };
      }
      const project = roots.find((p) =>
        input.projectId
          ? p.id === input.projectId
          : normalize(p.workspaceRoot) === normalize(s.cwd),
      );
      if (!project)
        return yield* new SessionImportError({
          message: "Select an existing destination project or add the session folder first.",
        });
      if (input.resumeNativeSession) {
        if (s.provider === "opencode" || normalize(project.workspaceRoot) !== normalize(s.cwd))
          return yield* new SessionImportError({
            message: "Native resume requires a matching Claude or Codex project.",
          });
        yield* native
          .importRecentAgentThreads(
            { projectId: project.id, expectedWorkspaceRoot: project.workspaceRoot },
            nativeId,
          )
          .pipe(Effect.mapError(failed));
        const shell = yield* threads.getThreadShell(nativeId).pipe(Effect.mapError(failed));
        if (!shell || shell.projectId !== project.id)
          return yield* new SessionImportError({
            message: "Native session unavailable. Import a copy instead.",
          });
        return { threadId: nativeId, projectId: project.id, created: true };
      }
      const messages = s.messages.map((m) => ({ ...m, text: m.text.slice(0, 200000) }));
      if (s.truncated || s.messages.some((m) => m.text.length > 200000))
        messages.unshift({
          role: "assistant",
          text: "Partial transcript imported. The original CLI session retains the full history.",
          createdAt: s.updatedAt,
        });
      return yield* importer
        .importThread({
          source,
          projectId: project.id,
          title: s.title.trim(),
          messages,
          userImport: true,
          modelSelection: {
            instanceId: ProviderInstanceId.make(driver),
            model: s.model || DEFAULT_MODEL_BY_PROVIDER[driver] || "default",
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          linkOrigin: undefined,
        })
        .pipe(Effect.mapError(failed));
    }),
  });
});
export const layer = Layer.effect(SessionImportService, make);
