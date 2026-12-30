import { isAbsolutePath } from "@t3tools/shared/path";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { instructionPaths, trace, type Turn } from "./attribution.ts";
import { detect } from "./detectors.ts";
import { AuditError, logAuditError, bounded, redact, under } from "./evidence.ts";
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
    scan = false,
  ) {
    let directory = path ?? caller?.worktreePath;
    if (!directory && caller) {
      const project = yield* projects.get(caller.projectId).pipe(
        Effect.mapError(
          (cause) =>
            new AuditError({
              kind: "orchestration_error",
              message: "Cannot load the project. Supply an absolute repoPath.",
              cause,
            }),
        ),
      );
      directory = Option.getOrUndefined(project)?.workspaceRoot;
    }
    if (!directory)
      return yield* new AuditError({
        kind: "invalid_request",
        message: "No caller workspace found. Supply an absolute repoPath.",
      });
    return yield* openRepo(directory, ref, scan);
  });

  const history = Effect.fn("GuardrailAudit.history")(function* (
    ids: readonly string[] = [],
    children = false,
    full = false,
  ) {
    const queue = new Set(ids.map((id) => ThreadId.make(id.trim())));
    const context: Array<(typeof ScanResult.Type.threadContext)[number]> = [];
    const turns: Turn[] = [];
    const reviewers = new Set<string>();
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
      const messages = records.messages.slice(-80);
      if (records.messages.length > 80) {
        truncated = true;
        const first = yield* threads
          .getTimelinePage(id, { view: "messages", afterPosition: -1, limit: 16 })
          .pipe(Effect.orElseSucceed(() => null));
        if (first) {
          const ids = first.items.flatMap(({ item }) =>
            item.type === "user_message" ? [item.messageId] : [],
          );
          const initial = yield* threads
            .getMessagesById(id, ids)
            .pipe(Effect.orElseSucceed(() => null));
          if (initial)
            messages.unshift(
              ...ids.flatMap((key) => {
                const m = initial.get(key);
                return m && !messages.some((r) => r.id === key) ? [m] : [];
              }),
            );
        }
      }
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
        const limit = full ? 12 : 6;
        const selected =
          prompts.length <= limit ? prompts : [prompts[0]!, ...prompts.slice(1 - limit)];
        const maxChars = Math.min(
          full ? 2000 : 800,
          Math.floor((full ? 5800 : 3200) / Math.max(1, selected.length)),
        );
        const userPrompts = bounded(
          selected.map((m) => {
            if (m.text.length > maxChars) truncated = true;
            return redact(m.text.slice(0, maxChars * 2)).slice(0, maxChars);
          }),
          12,
          full ? 6200 : 3600,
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
      const reviewer =
        shell.lineage.relationshipToParent === "subagent" &&
        /\b(?:review(?:er)?|audit(?:or)?|critique)\b/i.test(
          shell.title + " " + (messages.find((m) => m.role === "user")?.text.slice(0, 200) ?? ""),
        );
      if (reviewer) reviewers.add(id);
      const activity = yield* threads
        .getTimelinePage(id, { view: "activity", beforePosition: Infinity, limit: 100 })
        .pipe(Effect.orElseSucceed(() => null));
      if (!activity)
        warnings.push("Could not inspect activity for " + redact(id) + ". Check thread access.");
      else {
        if (activity.hasEarlier) truncated = true;
        for (const { item, sourceItemId, visibility } of activity.items) {
          if (visibility !== "local" || item.status !== "completed") continue;
          let evidence: unknown;
          if (
            item.type === "command_execution" &&
            (item.exitCode ?? 0) === 0 &&
            /\b(?:cat|rg|grep|sed|head|less|read_file|git show)\b/.test(item.input)
          )
            evidence = item.input;
          if (item.type === "file_search") evidence = item.pattern;
          if (
            item.type === "dynamic_tool" &&
            /(?:^|_)(?:read(?:_file)?|grep|search_files)$/i.test(item.toolName ?? "") &&
            Predicate.isObject(item.input)
          )
            evidence = item.input.file_path ?? item.input.path ?? item.input.pattern;
          if (typeof evidence === "string") {
            if (evidence.length > 1000) truncated = true;
            turns.push({
              threadId: id,
              messageId: sourceItemId,
              reviewer,
              text: evidence.slice(0, 1000),
              observed: true,
            });
          }
        }
      }
      for (const m of messages) {
        if (!m.delegatedCompletion && (m.role === "assistant" || m.senderThreadId)) {
          turns.push({
            threadId: m.senderThreadId ?? id,
            messageId: m.id,
            reviewer,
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
    for (const turn of turns) turn.reviewer = reviewers.has(turn.threadId);
    const threadContext = bounded(context, 12, full ? 7000 : 4300);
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
        kind: "invalid_request",
        message:
          "headRef and mergeBase need baseRef. Supply a base revision or omit both refs for local changes.",
      });
    if (input.paths?.some((p) => !relativePath(p)))
      return yield* new AuditError({
        kind: "invalid_request",
        message: "Use repository-relative paths without parent traversal.",
      });
    const head = input.baseRef ? (input.headRef ?? "HEAD") : undefined;
    const repo = yield* repository(input.repoPath, caller, input.baseRef, true);
    const diff = yield* repo.diff(head, input.mergeBase, input.paths);
    const siblings = /-guard/i.test(diff.patch)
      ? new Set(yield* repo.list("", diff.head))
      : new Set<string>();
    const scan = yield* Effect.try({
      try: () => detect(diff.patch, repo.config, input, siblings),
      catch: (cause) =>
        new AuditError({
          kind:
            Predicate.isObject(cause) && cause.code === "ERR_SCRIPT_EXECUTION_TIMEOUT"
              ? "timed_out"
              : "invalid_request",
          message:
            cause instanceof RangeError
              ? "Diff exceeds the scan budget. Narrow paths or commit range."
              : "Could not analyze this diff. Check extraPatterns for invalid or slow regexes and narrow paths.",
          cause,
        }),
    });
    const {
      threadContext,
      warnings,
      truncated: limited,
    } = yield* history(input.threadIds, false, input.detail === "full");
    const allWarnings = [...scan.warnings, ...diff.warnings, ...warnings];
    const shownWarnings = bounded(allWarnings, 20, 1400);
    const truncated =
      limited ||
      scan.truncated ||
      diff.warnings.length > 0 ||
      shownWarnings.length < allWarnings.length;
    return {
      ...scan,
      repoPath: repo.root,
      diffSpec: head
        ? input.baseRef + (input.mergeBase ? "..." : "..") + head
        : "HEAD vs working tree (including staged)",
      threadContext,
      ignoredFiles: scan.ignoredFiles + diff.ignored,
      warnings: shownWarnings,
      truncated,
      nextStep: truncated
        ? "Narrow paths or the commit range first. Check warnings and reduce threadIds if needed."
        : "Compare candidates with user prompts and verify every protected boundary before proposing changes.",
    };
  });

  const traceCauses = Effect.fn("GuardrailAuditService.traceCauses")(function* (
    input: typeof TraceInput.Type,
    caller?: Workspace,
  ) {
    if (
      input.samplePaths?.some((p) => !relativePath(p)) ||
      input.findingRefs?.some((f) => !relativePath(f.path))
    )
      return yield* new AuditError({
        kind: "invalid_request",
        message: "Use repository-relative samplePaths and findingRefs without parent traversal.",
      });
    const repo = yield* repository(input.repoPath, caller, input.ref);
    const paths = (yield* repo.list("")).filter(
      (p) => !repo.config.ignorePaths?.some((i) => under(p, i)),
    );
    const instructions = instructionPaths([
      ...(input.samplePaths ?? []),
      ...(input.findingRefs ?? []).map((f) => f.path),
    ]);
    for (const path of paths)
      if (/(?:^|\/)(?:\.cursor\/rules|\.claude\/agents)\//.test(path)) instructions.add(path);
    const banned = repo.config.bannedImports ?? [];
    const skills = input.skillPaths ?? [];
    const docPaths = paths.filter(
      (p) =>
        instructions.has(p) ||
        /(?:^|\/)(?:\.agents\/)?skills\/(?:.*\/)?SKILL\.md$/.test(p) ||
        (skills.includes(p) && /\.md$/i.test(p)),
    );
    const { files: docs, skipped: missingDocs } = yield* repo.read(docPaths, true);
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
    if (missingDocs)
      warnings.push(
        "Some instruction or skill files were unavailable. Fetch missing blobs and retry.",
      );
    const focus = input.categories;
    const tests = !focus?.length || focus.includes("code_police_test");
    const imports = banned.length > 0 && (!focus?.length || focus.includes("unasked_friction"));
    const candidates = paths.filter(
      (p) => sourceFile.test(p) && (imports || (tests && testFile.test(p))),
    );
    const { files, skipped } = yield* repo.read(candidates, true).pipe(
      Effect.tapError(logAuditError),
      Effect.orElseSucceed(() => ({
        files: new Map<string, string>(),
        skipped: candidates.length,
      })),
    );
    if (skipped)
      warnings.push(
        "Repository precedent incomplete. Some files were missing, binary, unreadable or over budget. Fetch missing blobs or narrow categories.",
      );
    const result = trace(
      input,
      docs,
      instructions,
      turns,
      precedent(files, banned, undefined, new Set(paths)),
    );
    const shownWarnings = bounded(warnings, 24, 4000);
    const truncated =
      limited ||
      skipped > 0 ||
      missingDocs > 0 ||
      result.truncated ||
      shownWarnings.length < warnings.length;
    return {
      ...result,
      repoPath: repo.root,
      ref: input.ref ?? "working tree",
      warnings: shownWarnings,
      truncated,
      nextStep: truncated
        ? "Narrow categories and sample paths first. Check warnings and increase maxCauses if needed."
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
        kind: "invalid_request",
        message: "Use a repository-relative scopePath without parent traversal.",
      });
    const repo = yield* repository(input.repoPath, caller, input.ref);
    const ignored = repo.config.ignorePaths ?? [];
    const paths = (yield* repo.list(scope)).filter((p) => !ignored.some((i) => under(p, i)));
    if (scope && !paths.some((p) => p.startsWith(scope + "/")))
      return yield* new AuditError({
        kind: "invalid_request",
        message: "The scope contains no visible files. Check scopePath, ignorePaths and ref.",
      });
    const banned = [
      ...new Set([...(repo.config.bannedImports ?? []), ...(input.bannedImports ?? [])]),
    ];
    if (banned.some((spec) => redact(spec) !== spec))
      return yield* new AuditError({
        kind: "invalid_request",
        message: "A banned module looks like a credential. Supply only plain module names.",
      });
    const selected = [
      ...new Set(input.rules ?? rules.filter((r) => r !== "no-guard-test-files")),
    ].filter((r) => r !== "no-banned-imports" || banned.length);
    if (!selected.length)
      return yield* new AuditError({
        kind: "invalid_request",
        message: "No banned modules configured. Supply bannedImports or select another rule.",
      });
    const eslint =
      input.stack === "eslint" ||
      ((input.stack ?? "auto") === "auto" &&
        paths.some((p) =>
          /^eslint\.config\.[cm]?[jt]s$/.test(p.slice(scope ? scope.length + 1 : 0)),
        ));
    const { files } = yield* repo.read(
      input.grandfatherExisting === false
        ? []
        : paths.filter(
            (p) =>
              sourceFile.test(p) && (testFile.test(p) || selected.includes("no-banned-imports")),
          ),
    );
    return {
      repoPath: repo.root,
      ...scaffold(input, scope, eslint, selected, banned, ignored, files, new Set(paths)),
    };
  });
  return GuardrailAuditService.of({ scanChanges, traceCauses, exportRules });
});
export const layer = Layer.effect(GuardrailAuditService, make);
