import {
  type ProviderAuthMethod,
  type ProviderInstanceId,
  ProviderSetupError,
} from "@t3tools/contracts";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/**
 * Sign-in runs the unmodified `claude auth login` and only passes the one-time code from claude.ai
 * to its stdin. T3 Code never reads, stores, or sends Claude's credentials: success is the CLI's
 * exit code plus `claude auth status`.
 */
const CLAUDE_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: "claudeai",
    name: "Claude subscription",
    description: "Use a Claude Pro, Max, Team, or Enterprise plan.",
    type: "agent",
  },
  {
    id: "console",
    name: "Anthropic Console",
    description: "Use API usage billing from an Anthropic Console account.",
    type: "agent",
  },
  {
    id: "sso",
    name: "Single sign-on",
    description: "Use your organization's SSO.",
    type: "agent",
  },
];

const STATUS_TIMEOUT = "30 seconds";
const MAX_URL_LENGTH = 16_384;
const MAX_CODE_LENGTH = 4_096;
const SIGN_IN_HOSTS = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/u;

const AuthStatus = Schema.fromJsonString(Schema.Struct({ loggedIn: Schema.Boolean }));
const decodeAuthStatus = Schema.decodeUnknownOption(AuthStatus);

/** A sign-in page link the CLI printed or opened; anything else is ignored. */
export function claudeSignInUrl(value: string): string | undefined {
  const text = value.trim();
  if (text.length > MAX_URL_LENGTH || /\s/u.test(text)) return undefined;
  const url = URL.parse(text);
  return url?.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    SIGN_IN_HOSTS.test(url.hostname)
    ? text
    : undefined;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** True when the sign-in URL redirects back to a local listener instead of showing a code to paste. */
export function claudeSignInUsesLoopbackCallback(value: string): boolean {
  const redirect = URL.parse(value)?.searchParams.get("redirect_uri");
  if (!redirect) return false;
  const parsed = URL.parse(redirect);
  return parsed?.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
}

function quoteShellArgument(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export const makeClaudeAuth = Effect.fn("ClaudeAuth.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  /** Instances that share one Claude config directory share one sign-in. */
  readonly credentialKey: string;
  readonly binaryPath: string;
  /** The instance's Claude environment, including CLAUDE_CONFIG_DIR when it has its own home. */
  readonly environment: NodeJS.ProcessEnv;
  /** Re-probes the provider after its sign-in changed. */
  readonly onChanged: Effect.Effect<void>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const spawnClaude = Effect.fnUntraced(function* (
    args: ReadonlyArray<string>,
    env: NodeJS.ProcessEnv,
    cwd: string,
  ) {
    const command = yield* resolveSpawnCommand(options.binaryPath, args, { env });
    return yield* spawner.spawn(
      ChildProcess.make(command.command, command.args, {
        env,
        extendEnv: false,
        shell: command.shell,
        cwd,
        // Closing the scope (cancel, timeout, shutdown) stops the CLI's whole process group.
        forceKillAfter: "3 seconds",
      }),
    );
  });

  /** Runs a short `claude auth` command to the end and returns its exit code and stdout. */
  const runAuthCommand = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
    return yield* Effect.gen(function* () {
      const child = yield* spawnClaude(args, options.environment, home);
      const [stdout, , exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: 64 * 1024 }),
          Stream.runDrain(child.stderr),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { exitCode: Number(exitCode), stdout: stdout.text };
    }).pipe(Effect.scoped, Effect.timeoutOption(STATUS_TIMEOUT), Effect.map(Option.getOrUndefined));
  });

  const isSignedIn = runAuthCommand(["auth", "status", "--json"]).pipe(
    Effect.map(
      (result) =>
        result !== undefined &&
        result.exitCode === 0 &&
        Option.exists(decodeAuthStatus(result.stdout), (status) => status.loggedIn),
    ),
    Effect.orElseSucceed(() => false),
  );

  const authenticate = Effect.fn("ClaudeAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    // "server": the client's browser runs on this machine, so the CLI's localhost callback works.
    // Anything else gets claude.ai's code page, and the client pastes the code back.
    const sameMachine = context.callbackMode === "server";
    // A helper stands in for the browser and records the link the CLI wanted to open, so no
    // browser ever opens on this machine. Windows has no portable helper, so it always gets the
    // pasted-code flow; a CLI that ignores BROWSER=true there opens the browser as it did before.
    const capturesBrowser = platform !== "win32";
    const directory = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: "t3-claude-login-" })
      .pipe(
        Effect.mapError((cause) =>
          failure("start", "Could not prepare Claude Code sign-in.", cause),
        ),
      );
    const capturedPath = path.join(directory, "url");
    const env: NodeJS.ProcessEnv = { ...options.environment };
    const openedUrl = yield* Deferred.make<string>();
    // Cleared when the folder watch fails, so the flow uses the link the CLI prints.
    let capturing = capturesBrowser;
    if (capturesBrowser) {
      const helper = path.join(directory, "browser");
      const partial = path.join(directory, "url.partial");
      yield* fileSystem
        .writeFileString(
          helper,
          `#!/bin/sh\nprintf '%s\\n' "$1" > ${quoteShellArgument(partial)} && mv ${quoteShellArgument(partial)} ${quoteShellArgument(capturedPath)}\n`,
          { mode: 0o700 },
        )
        .pipe(
          Effect.mapError((cause) =>
            failure("start", "Could not prepare Claude Code sign-in.", cause),
          ),
        );
      env.BROWSER = helper;
      const readCaptured = fileSystem.readFileString(capturedPath).pipe(
        Effect.map((text) => claudeSignInUrl(text)),
        Effect.orElseSucceed(() => undefined),
        Effect.flatMap((url) =>
          url === undefined ? Effect.void : Deferred.succeed(openedUrl, url).pipe(Effect.asVoid),
        ),
      );
      const watching = yield* Deferred.make<void>();
      const markWatching = () => Deferred.doneUnsafe(watching, Exit.void);
      yield* fileSystem.watch(directory, { onReady: markWatching }).pipe(
        Stream.runForEach(() => readCaptured),
        Effect.catch(() =>
          Effect.sync(() => {
            capturing = false;
          }),
        ),
        Effect.ensuring(Effect.sync(markWatching)),
        Effect.forkScoped,
      );
      yield* Deferred.await(watching);
    } else {
      // The CLI reads BROWSER=true as "no browser" and only prints its link.
      env.BROWSER = "true";
    }

    // Set once the CLI runs: it can save an account even when the flow is cancelled.
    let changePending = false;
    const reportChange = Effect.suspend(() => {
      if (!changePending) return Effect.void;
      changePending = false;
      return options.onChanged;
    });
    // Added before the spawn, so closing the scope stops the CLI first.
    yield* Effect.addFinalizer(() => reportChange);
    const child = yield* spawnClaude(["auth", "login", `--${methodId}`], env, directory).pipe(
      Effect.mapError((cause) => failure("start", "Could not start Claude Code sign-in.", cause)),
    );
    changePending = true;
    const exited = yield* child.exitCode.pipe(
      Effect.map(Number),
      Effect.mapError((cause) =>
        failure("start", "Claude Code sign-in stopped unexpectedly.", cause),
      ),
      Effect.forkScoped,
    );
    const stdin = yield* Queue.unbounded<string>();
    yield* Stream.fromQueue(stdin).pipe(
      Stream.encodeText,
      Stream.run(child.stdin),
      Effect.ignore,
      Effect.forkScoped,
    );
    const printedUrl = yield* Deferred.make<string>();
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const url = line.trim().startsWith("https://") ? claudeSignInUrl(line) : undefined;
        return url === undefined
          ? Effect.void
          : Deferred.succeed(printedUrl, url).pipe(Effect.asVoid);
      }),
      Effect.ignore,
      Effect.forkScoped,
    );
    yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);

    const stoppedEarly = Fiber.join(exited).pipe(
      Effect.andThen(
        Effect.fail(failure("start", "Claude Code stopped before it showed a sign-in link.")),
      ),
    );
    const useOpenedUrl = sameMachine && capturing;
    const url = yield* Effect.raceFirst(
      Deferred.await(useOpenedUrl ? openedUrl : printedUrl),
      stoppedEarly,
    );
    const acceptsCodeCallback = !useOpenedUrl || !claudeSignInUsesLoopbackCallback(url);
    let submitted = false;
    yield* context.setInteraction(
      {
        type: "browser",
        id: context.flowId,
        url,
        requiresConsent: false,
        // A localhost redirect completes automatically; claude.ai's code page shows a code to paste back.
        acceptsCallback: acceptsCodeCallback,
        callbackKind: "code",
      },
      undefined,
      acceptsCodeCallback
        ? // Untraced, and never logged: the argument is the one-time code.
          Effect.fnUntraced(function* (pasted: string) {
            const code = pasted.trim();
            if (submitted) {
              return yield* failure(
                "complete",
                "A code was already sent. Start sign-in again to retry.",
              );
            }
            if (code.length === 0 || code.length > MAX_CODE_LENGTH || /\s/u.test(code)) {
              return yield* failure(
                "complete",
                "Paste the code that claude.ai shows, then try again.",
              );
            }
            submitted = true;
            yield* Queue.offer(stdin, `${code}\n`);
            yield* context.verifying;
          })
        : undefined,
    );

    const exitCode = yield* Fiber.join(exited);
    yield* context.verifying;
    // The CLI may have changed the sign-in even when a check below fails.
    yield* reportChange;
    if (exitCode !== 0) {
      return yield* failure("start", "Claude Code could not finish sign-in. Start sign-in again.");
    }
    if (!(yield* isSignedIn)) {
      return yield* failure(
        "start",
        "Claude Code did not report a signed-in account. Start sign-in again.",
      );
    }
  });

  const logout = Effect.gen(function* () {
    const result = yield* runAuthCommand(["auth", "logout"]).pipe(
      Effect.mapError((cause) => failure("logout", "Could not sign out of Claude Code.", cause)),
    );
    yield* options.onChanged;
    if (result?.exitCode !== 0) {
      return yield* failure("logout", "Could not sign out of Claude Code.");
    }
    return "Signed out of Claude Code.";
  });

  const controller: ProviderAuthController = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: options.credentialKey },
    methods: Effect.succeed(CLAUDE_AUTH_METHODS),
    defaultMethodId: "claudeai",
    authenticate,
    logout,
  });
  return controller;
});
