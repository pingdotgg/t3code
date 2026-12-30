import { isAbsolutePath } from "@t3tools/shared/path";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { instructionPaths, trace, type Turn } from "./attribution.ts";
import { detect } from "./detectors.ts";
import { AuditError, bounded, redact, under } from "./evidence.ts";
import { sourceFile, testFile } from "./mechanical.ts";
import { makeOpenRepo, relativePath } from "./repository.ts";
import { precedent, scaffold } from "./scaffold.ts";
import {
  rules,
  type ScanInput,
  type ScanResult,
  type TraceInput,
  type TraceResult,
  type ExportInput,
  type ExportResult,
} from "./schemas.ts";

type Workspace = Pick<OrchestrationV2ThreadShell, "projectId" | "worktreePath">;
export type Operation<Input, Result> = (
  input: Input,
  caller?: Workspace,
) => Effect.Effect<Result, AuditError>;
export class GuardrailAuditService extends Context.Service<
  GuardrailAuditService,
  {
    readonly scanChanges: Operation<typeof ScanInput.Type, typeof ScanResult.Type>;
    readonly traceCauses: Operation<typeof TraceInput.Type, typeof TraceResult.Type>;
    readonly exportRules: Operation<typeof ExportInput.Type, typeof ExportResult.Type>;
  }
>()("t3/guardrails/GuardrailAuditService") {}

const make = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const openRepo = yield* makeOpenRepo;
  const repository = Effect.fn("GuardrailAudit.repository")(function* (
    path: string | undefined,
    caller: Workspace | undefined,
    ref?: string,
  ) {
    let directory = path ?? caller?.worktreePath;
    if (!directory && caller) {
      const project = yield* projects.get(caller.projectId).pipe(
        Effect.mapError(
          (cause) =>
            new AuditError({
              message: "Cannot load the project. Supply an absolute repoPath.",
              cause,
            }),
        ),
      );
      directory = Option.getOrUndefined(project)?.workspaceRoot;
    }
    if (!directory)
      return yield* new AuditError({
        message: "No caller workspace found. Supply an absolute repoPath.",
      });
    return yield* openRepo(directory, ref);
  });

  const history = Effect.fn("GuardrailAudit.history")(function* (
    ids: readonly string[] = [],
    children = false,
    full = false,
  ) {
    const queue = new Set(ids.map((id) => ThreadId.make(id.trim())));
    const context: Array<(typeof ScanResult.Type.threadContext)[number]> = [];
    const turns: Turn[] = [];
    const warnings: string[] = [];
    let truncated = false;
    let count = 0;
    for (const id of queue) {
      if (++count > 24) {
        truncated = true;
        break;
      }
      const shell = yield* threads.getThreadShell(id).pipe(Effect.orElseSucceed(() => null));
      if (!shell || shell.deletedAt !== null) {
        warnings.push("Thread unavailable: " + redact(id) + ". Check the local thread ID.");
        continue;
      }
      const records = yield* threads
        .getThreadRecords(id, ["messages", "runs"], {
          runIds: shell.latestRunId ? [shell.latestRunId] : [],
          messageRoles: children ? ["user", "assistant"] : ["user"],
          recentMessageLimit: 81,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (!records) {
        warnings.push("Could not read messages for " + redact(id) + ". Check thread access.");
        continue;
      }
      if (records.messages.length > 80) truncated = true;
      const messages = records.messages.slice(-80);
      if (!children) {
        const prompts = messages.filter(
          (m) =>
            m.role === "user" &&
            m.createdBy === "user" &&
            !m.senderThreadId &&
            !m.linkedSender &&
            !m.notification &&
            !m.delegatedCompletion,
        );
        const maxChars = full ? 3000 : 800;
        const userPrompts = bounded(
          prompts.slice(0, full ? 12 : 5).map((m) => {
            if (m.text.length > maxChars) truncated = true;
            return redact(m.text.slice(0, maxChars * 2)).slice(0, maxChars);
          }),
          12,
          full ? 18000 : 6000,
        );
        const prs =
          shell.pullRequests?.filter((p) => p.source !== "stack-dismissed") ??
          (shell.linkedPullRequest ? [shell.linkedPullRequest] : []);
        if (userPrompts.length < prompts.length || prs.length > 12) truncated = true;
        const author = records.runs.find((run) => run.id === shell.latestRunId) ?? shell;
        context.push({
          threadId: id,
          provider: author.providerInstanceId,
          model: author.modelSelection.model,
          userPrompts,
          pullRequests: prs.slice(0, 12).map(({ repository, number }) => ({ repository, number })),
        });
        continue;
      }
      const reviewer = /review|audit|critique/i.test(
        shell.title + " " + (messages.find((m) => m.role === "user")?.text.slice(0, 200) ?? ""),
      );
      for (const m of messages) {
        if (m.role === "assistant" || m.senderThreadId || m.delegatedCompletion) {
          turns.push({
            threadId: id,
            messageId: m.id,
            reviewer: reviewer || !!m.delegatedCompletion,
            text: m.text.slice(0, 16000),
          });
          if (m.text.length > 16000) truncated = true;
        }
      }
      const delegates = yield* threads
        .listAppOwnedChildThreadIds(id)
        .pipe(Effect.orElseSucceed(() => null));
      if (delegates === null)
        warnings.push("Could not list delegates for " + redact(id) + ". Check thread access.");
      for (const child of delegates ?? []) queue.add(child);
      if (shell.lineage.relationshipToParent === "subagent" && shell.lineage.parentThreadId)
        queue.add(shell.lineage.parentThreadId);
    }
    const threadContext = bounded(context, 12, full ? 24000 : 9000);
    return {
      threadContext,
      turns,
      warnings,
      truncated: truncated || (!children && threadContext.length < context.length),
    };
  });

  const scanChanges = Effect.fn("GuardrailAuditService.scanChanges")(function* (
    input: typeof ScanInput.Type,
    caller?: Workspace,
  ) {
    if (!input.baseRef && (input.headRef || input.mergeBase))
      return yield* new AuditError({
        message:
          "headRef and mergeBase need baseRef. Supply a base revision or omit both refs for local changes.",
      });
    if (input.paths?.some((p) => !relativePath(p)))
      return yield* new AuditError({
        message: "Use repository-relative paths without parent traversal.",
      });
    const head = input.baseRef ? (input.headRef ?? "HEAD") : undefined;
    const repo = yield* repository(input.repoPath, caller, head);
    const patch = yield* repo.diff(input.baseRef, input.mergeBase, input.paths);
    const scan = yield* Effect.try({
      try: () => detect(patch, repo.config, input),
      catch: (cause) =>
        new AuditError({
          message:
            "Could not analyze this diff. Check extraPatterns for invalid or slow regexes and narrow paths.",
          cause,
        }),
    });
    const {
      threadContext,
      warnings,
      truncated: limited,
    } = yield* history(input.threadIds, false, input.detail === "full");
    const truncated = limited || scan.truncated;
    return {
      ...scan,
      repoPath: repo.root,
      diffSpec: head
        ? input.baseRef + (input.mergeBase ? "..." : "..") + head
        : "HEAD vs working tree (including staged)",
      threadContext,
      warnings: [...scan.warnings, ...warnings],
      truncated,
      nextStep: truncated
        ? "Narrow paths or threadIds, or request full detail before deciding."
        : "Compare candidates with user prompts and verify every protected boundary before proposing changes.",
    };
  });

  const traceCauses = Effect.fn("GuardrailAuditService.traceCauses")(function* (
    input: typeof TraceInput.Type,
    caller?: Workspace,
  ) {
    if (input.samplePaths?.some((p) => !relativePath(p)))
      return yield* new AuditError({
        message: "Use repository-relative samplePaths without parent traversal.",
      });
    const repo = yield* repository(input.repoPath, caller, input.ref);
    const paths = (yield* repo.list("")).filter(
      (p) => !repo.config.ignorePaths?.some((i) => under(p, i)),
    );
    const instructions = instructionPaths(input.samplePaths ?? []);
    const banned = repo.config.bannedImports ?? [];
    const skills = input.skillPaths ?? [];
    const docPaths = paths.filter(
      (p) =>
        instructions.has(p) ||
        /(?:^|\/)(?:\.agents\/)?skills\/(?:.*\/)?SKILL\.md$/.test(p) ||
        (skills.includes(p) && /\.md$/i.test(p)),
    );
    const docs = yield* repo.read(docPaths);
    const {
      turns,
      warnings,
      truncated: limited,
    } = yield* history(input.threadIds, true, input.detail === "full");
    for (const skill of skills) {
      if (docs.has(skill)) continue;
      const local =
        /\.md$/i.test(skill) && isAbsolutePath(skill)
          ? yield* repo.local(skill).pipe(Effect.orElseSucceed(() => null))
          : null;
      if (local !== null) docs.set(skill, local);
      else warnings.push("Skill unavailable: " + redact(skill) + ". Check the path or revision.");
    }
    const files = yield* repo.read(
      paths.filter(
        (p) =>
          (testFile.test(p) && sourceFile.test(p)) || (banned.length > 0 && sourceFile.test(p)),
      ),
    );
    const result = trace(input, docs, instructions, turns, precedent(files, banned));
    const shownWarnings = bounded(warnings, 24, 4000);
    const truncated = limited || result.truncated || shownWarnings.length < warnings.length;
    return {
      ...result,
      repoPath: repo.root,
      ref: input.ref ?? "working tree",
      warnings: shownWarnings,
      truncated,
      nextStep: truncated
        ? "Focus categories and keywords, request full detail or increase maxCauses."
        : "Check the cited evidence against the request. Treat attribution as a hypothesis.",
    };
  });

  const exportRules = Effect.fn("GuardrailAuditService.exportRules")(function* (
    input: typeof ExportInput.Type,
    caller?: Workspace,
  ) {
    const scope = (input.scopePath ?? "").replace(/^\.(?:\/|$)/, "").replace(/\/+$/, "");
    if (!relativePath(input.scopePath ?? ""))
      return yield* new AuditError({
        message: "Use a repository-relative scopePath without parent traversal.",
      });
    const repo = yield* repository(input.repoPath, caller, input.ref);
    const ignored = repo.config.ignorePaths ?? [];
    const paths = (yield* repo.list(scope)).filter((p) => !ignored.some((i) => under(p, i)));
    if (scope && !paths.some((p) => p.startsWith(scope + "/")))
      return yield* new AuditError({
        message: "The scope contains no visible files. Check scopePath, ignorePaths and ref.",
      });
    const banned = [
      ...new Set([...(repo.config.bannedImports ?? []), ...(input.bannedImports ?? [])]),
    ];
    if (banned.some((spec) => redact(spec) !== spec))
      return yield* new AuditError({
        message: "A banned module looks like a credential. Supply only plain module names.",
      });
    const selected = [...new Set(input.rules ?? rules)].filter(
      (r) => r !== "no-banned-imports" || banned.length,
    );
    if (!selected.length)
      return yield* new AuditError({
        message: "No banned modules configured. Supply bannedImports or select another rule.",
      });
    const eslint =
      input.stack === "eslint" ||
      ((input.stack ?? "auto") === "auto" &&
        paths.some((p) =>
          /^eslint\.config\.[cm]?[jt]s$/.test(p.slice(scope ? scope.length + 1 : 0)),
        ));
    const files = yield* repo.read(
      input.grandfatherExisting === false
        ? []
        : paths.filter(
            (p) =>
              sourceFile.test(p) && (testFile.test(p) || selected.includes("no-banned-imports")),
          ),
    );
    return {
      repoPath: repo.root,
      ...scaffold(input, scope, eslint, selected, banned, ignored, files),
    };
  });
  return GuardrailAuditService.of({ scanChanges, traceCauses, exportRules });
});
export const layer = Layer.effect(GuardrailAuditService, make);
