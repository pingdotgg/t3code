import { linkOriginIsFenced, ProjectId, type ProjectScript, ThreadId } from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import {
  projectScriptRuntimeEnv,
  projectScriptTerminalInput,
  resolveProjectScripts,
  projectScriptAppliesToRoots,
  projectScriptTargets,
  settleProjectScript,
  setupProjectScript,
} from "@t3tools/shared/projectScripts";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { worktreeDependencyEnvironment } from "../workspace/worktreeDependencyEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as ProjectService from "./ProjectService.ts";
import { cutGraphemes } from "./WorktreeSetupTracker.ts";

export interface ProjectSetupScriptRunnerResultNoScript {
  readonly status: "no-script";
}

export interface ProjectSetupScriptRunnerResultStarted {
  readonly status: "started";
  readonly scriptId: string;
  readonly scriptName: string;
  readonly scriptCommand: string;
  readonly terminalId: string;
  readonly cwd: string;
  readonly async: boolean;
  /**
   * Resolves with `true` once the command has been written to the setup terminal. Waits until the
   * command reaches the shell, which can follow a startup prompt; false if it never does.
   */
  readonly commandWritten?: Effect.Effect<boolean>;
  /** Null exit code means the terminal exited or closed before the sentinel. */
  readonly completion?: Effect.Effect<ProjectSetupScriptCompletion>;
}

export interface ProjectSetupScriptCompletion {
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly skipped?: true;
}

export interface ProjectSetupScriptOutputLine {
  readonly line: string;
}

/**
 * A thread a link below full access started does not run this project's setup
 * script: the script is the user's own code, and such a link only grants T3's
 * tools (see `mcp/linkOrigin.ts`).
 */
export interface ProjectSetupScriptRunnerResultSkippedForLink {
  readonly status: "skipped-for-link";
}

export type ProjectSetupScriptRunnerResult =
  | ProjectSetupScriptRunnerResultNoScript
  | ProjectSetupScriptRunnerResultSkippedForLink
  | ProjectSetupScriptRunnerResultStarted;

export interface ProjectSetupScriptRunnerInput {
  readonly threadId: string;
  readonly projectId?: string;
  readonly projectCwd?: string;
  readonly worktreePath: string;
  readonly trigger?: "setup" | "settle";
  readonly repositoryRootIds?: NonNullable<ProjectScript["repositoryRootIds"]>;
  readonly script?: ProjectScript;
  readonly canWriteCommand?: Effect.Effect<boolean>;
  readonly project?: {
    readonly id: ProjectId;
    readonly workspaceRoot: string;
    readonly scripts: ReadonlyArray<ProjectScript>;
  };
  readonly observeCompletion?: {
    readonly onOutputLine?: (line: string) => Effect.Effect<void>;
  };
}

export class ProjectSetupScriptOperationError extends Schema.TaggedError<
  ProjectSetupScriptOperationError,
  { readonly brand: unique symbol }
>()("ProjectSetupScriptOperationError", {
  threadId: Schema.String,
  projectId: Schema.optional(Schema.String),
  projectCwd: Schema.optional(Schema.String),
  worktreePath: Schema.String,
  operation: Schema.Literals(["readThread", "resolveProject", "readSettings", "openTerminal"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Project setup script operation '${this.operation}' failed for thread '${this.threadId}' in '${this.worktreePath}'.`;
  }
}

export class ProjectSetupScriptProjectNotFoundError extends Schema.TaggedError<
  ProjectSetupScriptProjectNotFoundError,
  { readonly brand: unique symbol }
>()("ProjectSetupScriptProjectNotFoundError", {
  threadId: Schema.String,
  projectId: Schema.optional(Schema.String),
  projectCwd: Schema.optional(Schema.String),
  worktreePath: Schema.String,
}) {
  override get message(): string {
    return `Project was not found for setup script execution for thread '${this.threadId}' in '${this.worktreePath}'.`;
  }
}

export const ProjectSetupScriptRunnerError = Schema.Union([
  ProjectSetupScriptOperationError,
  ProjectSetupScriptProjectNotFoundError,
]);
export type ProjectSetupScriptRunnerError = typeof ProjectSetupScriptRunnerError.Type;

export class ProjectSetupScriptRunner extends Context.Service<
  ProjectSetupScriptRunner,
  {
    readonly runForThread: (
      input: ProjectSetupScriptRunnerInput,
    ) => Effect.Effect<ProjectSetupScriptRunnerResult, ProjectSetupScriptRunnerError>;
  }
>()("t3/project/ProjectSetupScriptRunner") {}

/** @public */
// Random per-run tokens prevent script output from spoofing completion.
const COMPLETION_SENTINEL_PREFIX = "__T3_SETUP_DONE__";
const OUTPUT_LINE_MAX_LENGTH = 400;
const PARTIAL_LINE_MAX_LENGTH = 4_096;

function completionSentinel(token: string): string {
  return `${COMPLETION_SENTINEL_PREFIX}_${token}:`;
}

function completionSentinelPattern(token: string): RegExp {
  return new RegExp(`${COMPLETION_SENTINEL_PREFIX}_${token}:(-?\\d+)`);
}

// ECMA-48: CSI, OSC, then any other escape as intermediates (0x20-0x2F) and one final byte.
// An escape still open at the end continues in the next write, so none of it is text yet.
function stripTerminalControl(text: string): string {
  return text
    .replace(
      /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*\x1b?|[ -/]*)$|\x1b[ -/]*[0-~]/g,
      "",
    )
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

// Line editors (zsh, fish, nu, bash 5.1+) enable bracketed paste when they start reading a command.
const BRACKETED_PASTE_ON = "\x1b[?2004h";
const BRACKETED_PASTE_OFF = "\x1b[?2004l";
// Longer than one subprocess poll plus its ps timeout, so a startup prompt is seen as busy first.
const SHELL_QUIET_FALLBACK = "3 seconds";

function lineEditorReading(text: string, previous: boolean): boolean {
  const on = text.lastIndexOf(BRACKETED_PASTE_ON);
  const off = text.lastIndexOf(BRACKETED_PASTE_OFF);
  return on === off ? previous : on > off;
}

type CompletionShell = "posix" | "fish" | "nushell" | "powershell";

function resolveCompletionShell(shell: string): CompletionShell {
  const name = (shell.split("/").at(-1) ?? shell).toLowerCase();
  if (name === "fish") return "fish";
  if (name === "nu") return "nushell";
  if (name === "pwsh" || name === "powershell") return "powershell";
  return "posix";
}

const utf8 = new TextEncoder();
// Canonical TTY input (before a line editor starts reading) caps a line below 1 KiB on Linux.
const POSIX_MAX_LINE_BYTES = 1_023;
const POSIX_APPEND = '__t3_command="$__t3_command"';

function encodePosixScript(text: string): string {
  let encoded = "";
  for (const character of text) {
    const code = character.charCodeAt(0);
    if (character === "'") {
      encoded += "'\\''";
    } else if (character === "\\" || code <= 0x1f || code === 0x7f) {
      encoded += `\\0${code.toString(8).padStart(3, "0")}`;
    } else {
      encoded += character;
    }
  }
  return encoded;
}

// Line editors run each submitted line on its own, so every line must be a complete command.
function wrapPosixCommand(command: string, sentinel: string): string {
  const normalized = command.replace(/\r\n/g, "\n");
  // The `_` suffix keeps trailing newlines; the subshell contains exits and syntax errors.
  const evaluate = (payload: string) =>
    `( __t3_command=$(printf '%b_' ${payload}); eval "\${__t3_command%_}" ); printf '\\n${sentinel}%s\\n' "$?"`;
  const inline = evaluate(`'${encodePosixScript(normalized)}'`);
  if (utf8.encode(` ${inline}\r`).byteLength <= POSIX_MAX_LINE_BYTES) return inline;

  const maxChunkBytes = POSIX_MAX_LINE_BYTES - utf8.encode(` ${POSIX_APPEND}''\r`).byteLength;
  const lines: string[] = [];
  let prefix = "__t3_command=";
  let chunk = "";
  let chunkBytes = 0;
  for (const character of normalized) {
    const encoded = encodePosixScript(character);
    const bytes = utf8.encode(encoded).byteLength;
    if (chunkBytes + bytes > maxChunkBytes) {
      lines.push(`${prefix}'${chunk}'`);
      prefix = POSIX_APPEND;
      chunk = "";
      chunkBytes = 0;
    }
    chunk += encoded;
    chunkBytes += bytes;
  }
  lines.push(`${prefix}'${chunk}'`, `${evaluate('"$__t3_command"')}; unset __t3_command`);
  // The leading space gives every line the history suppression a short command gets.
  return lines.join("\r ");
}

function wrapCommandForCompletion(
  command: string,
  shell: CompletionShell,
  sentinel: string,
): string {
  const body = command.replace(/\r?\n/g, "\r");
  switch (shell) {
    case "powershell": {
      // PowerShell also reads typographic apostrophes as single quotes.
      const script = `\r${body}\r`.replace(/['\u2018-\u201b]/g, "$&$&");
      return [
        `$global:LASTEXITCODE = $null; $global:__t3ok = $null; $__t3s = '${script}'`,
        // Parse the script at run time: a syntax error or a throw would otherwise drop the sentinel.
        // Only the script itself sees its `$?`: record it at the end of its last block, inside a named block's braces.
        // A native success leaves `$LASTEXITCODE` at 0 through a later cmdlet failure, so a zero code defers to `$?`.
        "try { $__t3a = [scriptblock]::Create($__t3s).Ast; $__t3e = @($__t3a.EndBlock, $__t3a.ProcessBlock, $__t3a.BeginBlock) | Where-Object { $_ } | Select-Object -First 1; if ($__t3e) { $__t3s = $__t3s.Insert($__t3e.Extent.EndOffset - [int](-not $__t3e.Unnamed), [char]13 + '$global:__t3ok = $?' + [char]13) }; & ([scriptblock]::Create($__t3s)); $__t3c = if ($LASTEXITCODE) { $LASTEXITCODE } elseif ($false -eq $__t3ok) { 1 } else { 0 } } catch { $_ | Out-Host; $__t3c = 1 }",
        `Write-Host "${sentinel}$__t3c"`,
      ].join("; ");
    }
    case "fish":
      return `begin\r${body}\rend; printf '\\n${sentinel}%s\\n' $status`;
    case "nushell": {
      const escaped = command.replace(/["\\\x00-\x1f]/g, (char) =>
        char === '"' || char === "\\" ? `\\${char}` : `\\u{${char.charCodeAt(0).toString(16)}}`,
      );
      // Nu resolves imports before running cd; source a file rooted in the worktree.
      return [
        "$env.LAST_EXIT_CODE = 0",
        "let __t3f = try { mktemp --tmpdir-path $env.T3CODE_WORKTREE_PATH --suffix .nu .t3-setup-XXXXXXXX } catch {|e| print -e $e.msg; null }",
        `if $__t3f == null { $env.LAST_EXIT_CODE = 1 } else { try { [$"rm --permanent ($__t3f | to nuon)" "${escaped}"] | str join (char newline) | save --force --raw $__t3f; ^$nu.current-exe --login --commands $"cd $env.T3CODE_WORKTREE_PATH; source ($__t3f | to nuon)" } catch {|e| if $e != null and $e.exit_code? == null { print -e $e.msg }; if $env.LAST_EXIT_CODE == 0 { $env.LAST_EXIT_CODE = 1 } } }`,
        "let __t3c = $env.LAST_EXIT_CODE",
        "try { if $__t3f != null and ($__t3f | path exists) { rm --permanent $__t3f } } catch {|e| print -e $e.msg }",
        `print $"\\n${sentinel}($__t3c)"`,
      ].join("; ");
    }
    case "posix":
      return wrapPosixCommand(command, sentinel);
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const terminalManager = yield* TerminalManager.TerminalManager;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const serviceScope = yield* Effect.scope;

  const observeTerminalCompletion = Effect.fn("ProjectSetupScriptRunner.observeTerminalCompletion")(
    function* (input: {
      readonly threadId: string;
      readonly terminalId: string;
      readonly sentinel: string;
      readonly sentinelPattern: RegExp;
      /** The shell echoes typed input; lines ending with these are the wrapper, not output. */
      readonly echoedWrapperLines: ReadonlyArray<string>;
      readonly onOutputLine: ((line: string) => Effect.Effect<void>) | undefined;
    }) {
      const startedAtMs = yield* Clock.currentTimeMillis;
      const done = yield* Deferred.make<ProjectSetupScriptCompletion>();
      // Wait for the prompt redraw; closing earlier mistakes it for activity and preserves an idle shell.
      // A line editor's redraw also needs bracketed paste back on: zsh enables it after drawing the
      // prompt, bash before it, often in a separate write.
      const promptReturned = yield* Deferred.make<void>();
      let lineBuffer = "";
      let settled = false;
      let lineEditor = false;
      let reading = false;
      let carry = "";

      const settle = (exitCode: number | null, skipped?: true) =>
        Effect.suspend(() => {
          if (settled) return Effect.void;
          settled = true;
          return Clock.currentTimeMillis.pipe(
            Effect.flatMap((nowMs) =>
              Deferred.succeed(done, {
                exitCode,
                durationMs: nowMs - startedAtMs,
                ...(skipped === undefined ? {} : { skipped }),
              }),
            ),
            Effect.asVoid,
          );
        });

      const handleLine = (rawLine: string) =>
        Effect.suspend(() => {
          const sentinel = input.sentinelPattern.exec(rawLine);
          if (sentinel) {
            const parsed = Number(sentinel[1]);
            return settle(Number.isFinite(parsed) ? parsed : null);
          }
          const cleaned = stripTerminalControl(rawLine).trimEnd();
          if (
            cleaned.length === 0 ||
            cleaned.includes(input.sentinel) ||
            input.echoedWrapperLines.some((echoed) => cleaned.endsWith(echoed)) ||
            input.onOutputLine === undefined
          ) {
            return Effect.void;
          }
          return input.onOutputLine(cutGraphemes(cleaned, OUTPUT_LINE_MAX_LENGTH));
        });

      const unsubscribe = yield* terminalManager.subscribe((event) => {
        if (event.threadId !== input.threadId || event.terminalId !== input.terminalId) {
          return Effect.void;
        }
        if (event.type === "output") {
          const text = carry + event.data;
          carry = text.slice(-(BRACKETED_PASTE_ON.length - 1));
          reading = lineEditorReading(text, reading);
          lineBuffer += event.data;
          // Bare CR redraws progress in place; split redraws instead of growing one line.
          const lines = lineBuffer.split(/\r\n|\r|\n/);
          lineBuffer = lines.pop() ?? "";
          // Bound newline-free output; the sentinel has its own line, so retaining the tail is safe.
          if (lineBuffer.length > PARTIAL_LINE_MAX_LENGTH) {
            const start = lineBuffer.length - PARTIAL_LINE_MAX_LENGTH;
            lineBuffer = lineBuffer.slice(
              splitsSurrogatePair(lineBuffer, start) ? start + 1 : start,
            );
          }
          return Effect.forEach(lines, handleLine, { discard: true }).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                settled && (reading || !lineEditor) && stripTerminalControl(lineBuffer).length > 0
                  ? Deferred.succeed(promptReturned, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            ),
          );
        }
        if (event.type === "exited" || event.type === "closed") {
          return settle(null).pipe(Effect.andThen(Deferred.succeed(promptReturned, undefined)));
        }
        return Effect.void;
      });

      const completion = Deferred.await(done).pipe(
        // A shell with an empty prompt never prints one; do not wait forever.
        Effect.tap(() => Deferred.await(promptReturned).pipe(Effect.timeoutOption("1 second"))),
        Effect.ensuring(Effect.sync(() => unsubscribe())),
      );
      // A startup prompt waits for input on a line that has no newline yet.
      const flushPartialLine = Effect.suspend(() => {
        const partial = lineBuffer;
        lineBuffer = "";
        return handleLine(partial);
      });
      // Abandoning says nothing more will be observed, so stop listening even when the caller
      // never awaits `completion`.
      const abandon = (skipped?: true) =>
        Effect.sync(() => unsubscribe()).pipe(
          Effect.andThen(settle(null, skipped)),
          Effect.andThen(Deferred.succeed(promptReturned, undefined)),
        );
      // Programs the script runs can toggle bracketed paste too, so only the startup prompt decides.
      const expectLineEditor = Effect.sync(() => {
        lineEditor = true;
      });
      return { completion, unsubscribe, flushPartialLine, abandon, expectLineEditor };
    },
  );

  // Input typed during shell startup can be read by an rc-file prompt (fnm, nvm) instead of the
  // shell, which loses the command. Subscribe before the terminal opens so no activity is missed.
  const watchShellReadiness = Effect.fn("ProjectSetupScriptRunner.watchShellReadiness")(
    function* (input: {
      readonly threadId: string;
      readonly terminalId: string;
      readonly onStartupPrompt: Effect.Effect<void>;
    }) {
      const outcome = yield* Deferred.make<"ready" | "exited">();
      let reading = false;
      let carry = "";
      let busy = false;
      const activity = yield* Queue.make<void>({ capacity: 1, strategy: "sliding" });
      const unsubscribe = yield* terminalManager.subscribe((event) => {
        if (event.threadId !== input.threadId || event.terminalId !== input.terminalId) {
          return Effect.void;
        }
        let changed = false;
        // A new shell process starts idle; the manager resets its subprocess state without an event.
        if (event.type === "started" || event.type === "restarted") {
          changed = true;
          busy = false;
          reading = false;
          carry = "";
        }
        // Grid and label updates share activity events but do not mean the shell is still starting.
        if (event.type === "activity" && busy !== event.hasRunningSubprocess) {
          changed = true;
          busy = event.hasRunningSubprocess;
        }
        if (event.type === "output" && event.data.length > 0) {
          changed = true;
          const text = carry + event.data;
          carry = text.slice(-(BRACKETED_PASTE_ON.length - 1));
          reading = lineEditorReading(text, reading);
        }
        if (event.type === "exited" || event.type === "closed") {
          return Deferred.succeed(outcome, "exited").pipe(Effect.asVoid);
        }
        return reading
          ? Deferred.succeed(outcome, "ready").pipe(Effect.asVoid)
          : changed
            ? Queue.offer(activity, undefined).pipe(Effect.asVoid)
            : Effect.void;
      });
      // A startup prompt runs as a child process, so a busy shell keeps waiting for the user.
      const quiet = Effect.gen(function* () {
        while (true) {
          const changed = yield* Queue.take(activity).pipe(
            Effect.timeoutOption(SHELL_QUIET_FALLBACK),
          );
          if (Option.isSome(changed)) continue;
          if (!busy) return "quiet" as const;
          yield* input.onStartupPrompt;
        }
      });
      // Restored history can hold a previous shell's line editor state, so only live output counts.
      const wait = Deferred.await(outcome).pipe(Effect.raceFirst(quiet));
      return { wait, unsubscribe };
    },
  );

  const runForThread: ProjectSetupScriptRunner["Service"]["runForThread"] = Effect.fn(
    "ProjectSetupScriptRunner.runForThread",
  )(function* (input) {
    const errorContext = {
      threadId: input.threadId,
      worktreePath: input.worktreePath,
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      ...(input.projectCwd === undefined ? {} : { projectCwd: input.projectCwd }),
    };
    // A thread whose origin cannot be read might be a link's: run nothing.
    const thread = yield* threads.getThreadShell(ThreadId.make(input.threadId)).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectSetupScriptOperationError({
            ...errorContext,
            operation: "readThread",
            cause,
          }),
      ),
    );
    if (thread?.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin))
      return { status: "skipped-for-link" } as const;
    const suppliedProject = input.project;
    const projectById =
      suppliedProject ??
      (input.projectId
        ? yield* projects.getById(ProjectId.make(input.projectId)).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.mapError(
              (cause) =>
                new ProjectSetupScriptOperationError({
                  ...errorContext,
                  operation: "resolveProject",
                  cause,
                }),
            ),
          )
        : null);
    const project =
      suppliedProject ??
      projectById ??
      (input.projectCwd
        ? yield* projects.getByWorkspaceRoot(input.projectCwd).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.mapError(
              (cause) =>
                new ProjectSetupScriptOperationError({
                  ...errorContext,
                  operation: "resolveProject",
                  cause,
                }),
            ),
          )
        : null);

    if (!project) {
      return yield* new ProjectSetupScriptProjectNotFoundError(errorContext);
    }

    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectSetupScriptOperationError({
            ...errorContext,
            operation: "readSettings",
            cause,
          }),
      ),
    );
    const trigger = input.trigger ?? "setup";
    const scripts = resolveProjectScripts(settings, project);
    const script =
      input.script ??
      (trigger === "settle" ? settleProjectScript(scripts) : setupProjectScript(scripts));
    if (!script || !projectScriptAppliesToRoots(script, input.repositoryRootIds ?? [])) {
      return {
        status: "no-script",
      } as const;
    }

    // Earlier settle shells may still run foreground programs; do not type resumed settles into them.
    const terminalId =
      trigger === "settle"
        ? `settle-${script.id}-${(yield* random.uuidV4()).slice(0, 8)}`
        : `setup-${script.id}`;
    // A surviving setup shell may still hold a deleted worktree directory.
    if (trigger === "setup") {
      yield* terminalManager.close({ threadId: input.threadId, terminalId }).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectSetupScriptOperationError({
              ...errorContext,
              operation: "openTerminal",
              cause,
            }),
        ),
      );
    }
    const target = thread?.workspace
      ? projectScriptTargets(script, thread.workspace).find(
          (entry) => entry.worktreePath === input.worktreePath,
        )
      : undefined;
    const cwd = target?.cwd ?? input.worktreePath;
    const env = {
      ...projectScriptRuntimeEnv({
        project: { cwd: target?.sourcePath ?? project.workspaceRoot },
        worktreePath: input.worktreePath,
      }),
      ...(input.worktreePath ? worktreeDependencyEnvironment(settings, project.id) : {}),
      // Before client attachment, truecolor probes wait for terminal replies nobody can send.
      COLORTERM: "",
      // Project scripts keep the default shell; the preference is for interactive terminals only.
      T3CODE_TERMINAL_SHELL: "",
    };
    const observe = input.observeCompletion;
    const completionToken = observe ? (yield* random.uuidV4()).replaceAll("-", "") : null;
    const echoedWrapperLines: string[] = [];
    // Subscribe before opening so neither startup activity nor the sentinel can race the listeners.
    const observed =
      observe && completionToken
        ? yield* observeTerminalCompletion({
            threadId: input.threadId,
            terminalId,
            sentinel: completionSentinel(completionToken),
            sentinelPattern: completionSentinelPattern(completionToken),
            echoedWrapperLines,
            onOutputLine: observe.onOutputLine,
          })
        : undefined;
    const readiness = yield* watchShellReadiness({
      threadId: input.threadId,
      terminalId,
      onStartupPrompt: observed?.flushPartialLine ?? Effect.void,
    });
    const cleanupListeners = Effect.sync(() => {
      observed?.unsubscribe();
      readiness.unsubscribe();
    });
    const { completionShell, commandLine, shellPid } = yield* Effect.uninterruptibleMask(
      (restore) =>
        Effect.gen(function* () {
          const opened = yield* restore(
            terminalManager
              .open(
                {
                  threadId: input.threadId,
                  terminalId,
                  keepOnSettle: trigger === "settle",
                  stopOnSettle: script.stopOnSettle ?? false,
                  cwd,
                  worktreePath: input.worktreePath,
                  env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0" },
                },
                { closeOnInterrupt: true },
              )
              .pipe(
                Effect.zipWith(
                  terminalManager
                    .getShell({ threadId: input.threadId, terminalId })
                    .pipe(
                      Effect.catchTags({ TerminalNotRunningError: () => Effect.succeed(null) }),
                    ),
                  (snapshot, shell) => ({ shell, pid: snapshot.pid }),
                ),
                Effect.onError(() =>
                  cleanupListeners.pipe(
                    Effect.andThen(observed?.abandon() ?? Effect.void),
                    Effect.andThen(terminalManager.close({ threadId: input.threadId, terminalId })),
                    Effect.ignore,
                  ),
                ),
                Effect.mapError(
                  (cause) =>
                    new ProjectSetupScriptOperationError({
                      ...errorContext,
                      operation: "openTerminal",
                      cause,
                    }),
                ),
              ),
          );
          const { shell } = opened;
          if (shell === null) {
            yield* cleanupListeners;
            yield* observed?.abandon() ?? Effect.void;
            return { completionShell: null, commandLine: null, shellPid: null };
          }
          const completionShell = resolveCompletionShell(shell);
          let commandLine = script.command;
          if (observe && completionToken) {
            commandLine = wrapCommandForCompletion(
              script.command,
              completionShell,
              completionSentinel(completionToken),
            );
          }
          echoedWrapperLines.push(...commandLine.split("\r").filter((line) => line.length > 0));
          return { completionShell, commandLine, shellPid: opened.pid };
        }),
    );

    // Return once the terminal exists so callers can show it while a startup prompt waits.
    // PowerShell has no line-editor signal.
    const commandWriter = yield* Effect.uninterruptible(
      (completionShell === "powershell" || completionShell === null
        ? Effect.succeed("ready" as const)
        : readiness.wait.pipe(
            Effect.tap((shell) =>
              shell === "ready" ? (observed?.expectLineEditor ?? Effect.void) : Effect.void,
            ),
          )
      ).pipe(
        Effect.flatMap(
          Effect.fnUntraced(function* (shell) {
            if (shell === "exited" || commandLine === null) {
              yield* observed?.abandon() ?? Effect.void;
              return false;
            }
            const writeInput = {
              threadId: input.threadId,
              terminalId,
              // A shell that exited before this write would otherwise drop it without an error.
              ...(shellPid === null ? {} : { expectedPid: shellPid }),
              // A live line editor takes the whole line as one paste, so line-editor plugins
              // (zsh-autopair) cannot rewrite typed keys and macOS zsh cannot garble long multiline input.
              data:
                shell === "ready" && completionShell === "posix"
                  ? `\x1b[200~ ${commandLine.replaceAll("\r", "\n")}\x1b[201~\r`
                  : projectScriptTerminalInput(commandLine),
            };
            if (input.canWriteCommand === undefined) {
              // Strict: an exited shell fails the write instead of dropping it silently.
              yield* terminalManager.write(writeInput, undefined, { requireRunning: true });
              return true;
            }
            const written = yield* terminalManager.writeAuthorized(
              writeInput,
              input.canWriteCommand,
            );
            if (!written) yield* observed?.abandon(true) ?? Effect.void;
            return written;
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("project script command was not written", {
            ...errorContext,
            terminalId,
            cause,
          }).pipe(Effect.andThen(observed?.abandon() ?? Effect.void), Effect.as(false)),
        ),
        Effect.ensuring(Effect.sync(() => readiness.unsubscribe())),
        Effect.forkIn(serviceScope),
      ),
    );

    const abortSetupTerminal = Fiber.interrupt(commandWriter).pipe(
      Effect.andThen(cleanupListeners),
      Effect.andThen(observed?.abandon() ?? Effect.void),
      Effect.andThen(terminalManager.close({ threadId: input.threadId, terminalId })),
      Effect.ignore,
    );

    const completion = observed?.completion.pipe(
      Effect.onInterrupt(() => abortSetupTerminal),
      Effect.tap(({ exitCode }) => {
        if (exitCode !== 0) return Effect.void;
        // Nothing closes a settle shell later, so a prompt hook still running (a git prompt)
        // must not fail an idle check and leave it holding the settled worktree.
        if (trigger === "settle") {
          return terminalManager.close({ threadId: input.threadId, terminalId }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to close settle script terminal", {
                ...errorContext,
                terminalId,
                error: error.message,
              }),
            ),
          );
        }
        return terminalManager.closeIdle({ threadId: input.threadId, terminalId });
      }),
    );

    return {
      status: "started",
      scriptId: script.id,
      scriptName: script.name,
      scriptCommand: script.command,
      terminalId,
      cwd,
      async: script.async !== false,
      commandWritten: Fiber.join(commandWriter).pipe(Effect.onInterrupt(() => abortSetupTerminal)),
      ...(completion ? { completion } : {}),
    } as const;
  });

  return ProjectSetupScriptRunner.of({ runForThread });
});

export const layer = Layer.effect(ProjectSetupScriptRunner, make);
