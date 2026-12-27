import {
  GitHistoryError,
  type GitConsoleEntry,
  type GitHistoryGenerateCommitMessageInput,
  type GitHistoryGenerateCommitMessageResult,
  type GitHistoryMutationAction,
  type GitHistoryMutationResult,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { conventionalCommitsTextGenerationPolicy } from "../textGeneration/TextGenerationPresets.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { redactGitConsoleArgs, redactGitConsoleText } from "./gitHistoryParsing.ts";
import { readGitHistory } from "./gitHistoryReads.ts";
import { runLoggedGit, summarizeFailure } from "./gitHistoryRemoteOps.ts";

function splitCommitSubjectAndBody(raw: string): {
  readonly subject: string;
  readonly body: string;
} {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  const [firstLine = "", ...rest] = normalized.split("\n");
  return {
    subject: firstLine.trim() || "Update files",
    body: rest
      .join("\n")
      .replace(/^(?:[ \t]*\n)+/, "")
      .trimEnd(),
  };
}

const runAmendCommit = Effect.fn("GitHistory.runAmendCommit")(function* (
  root: string,
  action: Extract<GitHistoryMutationAction, { kind: "commit" }>,
  entries: GitConsoleEntry[],
): Effect.fn.Return<GitHistoryMutationResult, GitHistoryError, GitVcsDriver.GitVcsDriver> {
  if (action.paths.length > 0) {
    const trackedRaw = yield* readGitHistory(root, ["ls-files", "-z", "--", ...action.paths]);
    const trackedSet = new Set(trackedRaw.split("\0").filter(Boolean));
    const untrackedToAdd = action.paths.filter((relPath) => !trackedSet.has(relPath));
    if (untrackedToAdd.length > 0) {
      const intent = yield* runLoggedGit(root, ["add", "-N", "--", ...untrackedToAdd]);
      entries.push(intent.entry);
    }
    const amended = yield* runLoggedGit(
      root,
      ["commit", "--amend", "--only", "-m", action.message.trim(), "--", ...action.paths],
      { timeoutMs: 120_000 },
    );
    entries.push(amended.entry);
    if (!amended.ok) {
      return {
        status: "failed",
        message: summarizeFailure(amended.entry, "Amend failed."),
        consoleEntries: entries,
      };
    }
  } else {
    const amended = yield* runLoggedGit(
      root,
      ["commit", "--amend", "--only", "--allow-empty", "-m", action.message.trim()],
      { timeoutMs: 120_000 },
    );
    entries.push(amended.entry);
    if (!amended.ok) {
      return {
        status: "failed",
        message: summarizeFailure(amended.entry, "Amend failed."),
        consoleEntries: entries,
      };
    }
  }
  const shaRes = yield* runLoggedGit(root, ["rev-parse", "HEAD"]);
  const commitSha = shaRes.ok ? shaRes.stdout.trim() : null;
  return {
    status: "ok",
    message: commitSha ? `Amended ${commitSha.slice(0, 8)}.` : "Commit amended.",
    commitSha,
    consoleEntries: entries,
  };
});

export const runCommitMutation = Effect.fn("GitHistory.runCommitMutation")(function* (
  root: string,
  action: Extract<GitHistoryMutationAction, { kind: "commit" }>,
  entries: GitConsoleEntry[],
): Effect.fn.Return<GitHistoryMutationResult, GitHistoryError, GitVcsDriver.GitVcsDriver> {
  if (action.amend) return yield* runAmendCommit(root, action, entries);
  if (action.paths.length === 0) {
    return {
      status: "failed",
      message: "Select at least one file to commit.",
      consoleEntries: entries,
    };
  }
  const git = yield* GitVcsDriver.GitVcsDriver;
  const { subject, body } = splitCommitSubjectAndBody(action.message);
  const hookLines: string[] = [];
  const started = yield* Clock.currentTimeMillis;
  const timestamp = DateTime.formatIso(yield* DateTime.now);
  const commitOutcome = yield* git
    .commit(root, subject, body, {
      timeoutMs: 120_000,
      stage: { filePaths: action.paths, unverified: true },
      progress: {
        onHookStarted: (name) => Effect.sync(() => void hookLines.push(`[hook:${name}] started`)),
        onOutputLine: ({ text }) => Effect.sync(() => void hookLines.push(text)),
        onHookFinished: ({ hookName, exitCode, durationMs }) =>
          Effect.sync(
            () =>
              void hookLines.push(
                `[hook:${hookName}] exited ${exitCode ?? 0}${durationMs !== null ? ` (${durationMs}ms)` : ""}`,
              ),
          ),
      },
    })
    .pipe(
      Effect.map((res) => ({ ok: true as const, commitSha: res.commitSha })),
      Effect.catchTags({
        GitNothingToCommitError: (err) =>
          Effect.succeed({ ok: false as const, detail: err.detail }),
        GitCommandError: (err) => Effect.succeed({ ok: false as const, detail: err.detail }),
      }),
    );
  const ended = yield* Clock.currentTimeMillis;
  entries.push({
    timestamp,
    command: ["git", "commit", "-m", subject, "--", ...redactGitConsoleArgs(action.paths)],
    cwd: root,
    durationMs: Math.max(0, ended - started),
    exitCode: commitOutcome.ok ? 0 : 1,
    stdout: commitOutcome.ok ? `Committed ${commitOutcome.commitSha.slice(0, 8)}` : "",
    stderr: redactGitConsoleText(
      [...hookLines, ...(commitOutcome.ok ? [] : [commitOutcome.detail])].join("\n"),
    ),
  });
  if (!commitOutcome.ok) {
    return {
      status: "failed",
      message: redactGitConsoleText(commitOutcome.detail) || "Commit failed.",
      consoleEntries: entries,
    };
  }
  return {
    status: "ok",
    message: `Committed ${commitOutcome.commitSha.slice(0, 8)}.`,
    commitSha: commitOutcome.commitSha,
    consoleEntries: entries,
  };
});

export const generateHistoryCommitMessage = Effect.fn("GitHistory.generateCommitMessage")(
  function* (input: GitHistoryGenerateCommitMessageInput) {
    if (input.paths.length === 0) {
      return yield* new GitHistoryError({ reason: "invalidPath" });
    }
    const git = yield* GitVcsDriver.GitVcsDriver;
    const textGenOpt = yield* Effect.serviceOption(TextGeneration.TextGeneration);
    const settingsOpt = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    if (Option.isNone(textGenOpt) || Option.isNone(settingsOpt)) {
      return yield* new GitHistoryError({ reason: "textGenerationUnavailable" });
    }
    const root = (yield* readGitHistory(input.cwd, ["rev-parse", "--show-toplevel"])).trim();
    const branch = yield* git
      .readCurrentBranch(root)
      .pipe(Effect.mapError((cause) => GitHistoryError.fromCause("git", cause)));
    const context = yield* git
      .prepareCommitContext(root, input.paths, { includePatch: true })
      .pipe(Effect.mapError((cause) => GitHistoryError.fromCause("git", cause)));
    if (!context) return yield* new GitHistoryError({ reason: "invalidPath" });
    const settings = yield* settingsOpt.value.getSettings.pipe(
      Effect.mapError((cause) => GitHistoryError.fromCause("textGenerationUnavailable", cause)),
    );
    const modelSelection =
      settings.sourceControlWriterModelSelection ?? settings.textGenerationModelSelection;
    const conventional = settings.sourceControlWritingStyle.mode === "conventional_commits";
    const generated = yield* textGenOpt.value
      .generateCommitMessage({
        cwd: root,
        branch,
        stagedSummary: context.stagedSummary.slice(0, 8_000),
        stagedPatch: context.stagedPatch.slice(0, 50_000),
        ...(conventional ? { policy: conventionalCommitsTextGenerationPolicy } : {}),
        modelSelection,
        projectId: null,
      })
      .pipe(
        Effect.mapError((cause) => GitHistoryError.fromCause("textGenerationUnavailable", cause)),
      );
    const subject = generated.subject.trim().split(/\r?\n/)[0]?.trim() || "Update project files";
    const body = generated.body.trim();
    return {
      subject,
      body,
      message: body.length > 0 ? `${subject}\n\n${body}` : subject,
    } satisfies GitHistoryGenerateCommitMessageResult;
  },
);
