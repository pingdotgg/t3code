import {
  ProviderSetupError,
  type ProviderAuthInteraction,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as NodeUtil from "node:util";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as ProviderAuth from "./auth.ts";
import * as ProviderAuthFlow from "./providerAuthFlow.ts";
import { spawnAndCollect } from "./snapshotProbe.ts";

const MAX_DETAIL_LENGTH = 500;
const MAX_LOGIN_OUTPUT_LINES = 5;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Appends a bounded reason to a fixed failure detail. */
export const appendFailureDetail = (detail: string, reason: string): string => {
  let message = reason.trim();
  if (message.length > MAX_DETAIL_LENGTH) {
    let end = 0;
    for (const { index, segment } of graphemes.segment(message)) {
      if (index + segment.length > MAX_DETAIL_LENGTH) break;
      end = index + segment.length;
    }
    message = `${message.slice(0, end).trimEnd()}…`;
  }
  if (message.length === 0) return detail;
  const trimmed = detail.trimEnd();
  const prefix = trimmed.endsWith(".") ? `${trimmed} ` : `${trimmed}. `;
  return `${prefix}${message}`;
};

const visibleLines = (output: string) =>
  NodeUtil.stripVTControlCharacters(output)
    .split("\n")
    // A carriage return inside a line redraws it, so only the text after the last one is visible.
    .map((line) => line.trimEnd())
    .map((line) => line.slice(line.lastIndexOf("\r") + 1).trim())
    .filter((line) => line.length > 0);

const lastPrintedLines = (output: string): string => {
  const lines = visibleLines(output).slice(-MAX_LOGIN_OUTPUT_LINES).join(" ");
  if (lines.length <= MAX_DETAIL_LENGTH) return lines;
  let tail = lines.slice(-(MAX_DETAIL_LENGTH - 1));
  const firstCodeUnit = tail.charCodeAt(0);
  if (firstCodeUnit >= 0xdc00 && firstCodeUnit <= 0xdfff) tail = tail.slice(1);
  return `…${tail.trimStart()}`;
};

const URL_PATTERN = /https?:\/\/[^\s"'<>`]+/gu;
// "code" in any case, a few words up to a colon ("code matches:"), then capitals and digits:
// `ABCD-1234`, or one group of 6+.
const USER_CODE_PATTERN =
  /\b[Cc][Oo][Dd][Ee]\b(?:[^\n:]{0,40}:)?\s*([A-Z0-9]{3,}(?:-[A-Z0-9]{3,})+|[A-Z0-9]{6,})(?![\w-])/gu;
// Device logins that wait for Enter before polling (Muse) only open a browser on this host.
const PRESS_ENTER_PROMPT = /press enter\b[^\n]*$/iu;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);

const signInUrl = (raw: string): string | undefined => {
  const trimmed = raw.replace(/[.,;:!?)\]}'"]+$/u, "");
  try {
    const url = new URL(trimmed);
    // A local callback server's address is where the browser returns, not where sign-in starts.
    if (LOOPBACK_HOSTS.has(url.hostname)) return undefined;
    return trimmed.length <= 16_384 ? trimmed : undefined;
  } catch {
    return undefined;
  }
};

const OAUTH_QUERY_PARAMS = ["client_id", "code_challenge", "response_type", "user_code"];
const isAuthorizationUrl = (raw: string) => {
  const url = new URL(raw);
  return (
    OAUTH_QUERY_PARAMS.some((param) => url.searchParams.has(param)) ||
    /\/(?:device|verify|activate)(?:\/|$)/iu.test(url.pathname)
  );
};

/**
 * The sign-in page and device code a login command printed, from its latest output. Undefined
 * while it has printed no sign-in page, so the output stays a terminal.
 */
function detectCliSignIn(
  output: string,
): { readonly url: string; readonly userCode?: string } | undefined {
  const text = visibleLines(output).join("\n");
  const urls = Array.from(text.matchAll(URL_PATTERN), (match) => signInUrl(match[0])).filter(
    (url) => url !== undefined,
  );
  // CLIs print informational links (terms, docs) after the sign-in page.
  const url = urls.findLast(isAuthorizationUrl) ?? urls.at(-1);
  if (url === undefined) return undefined;
  const userCode = Array.from(text.matchAll(USER_CODE_PATTERN), (match) => match[1]).at(-1);
  return userCode ? { url, userCode } : { url };
}

export interface CliLoginCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

/**
 * Runs a provider's own login command in a PTY on the host until it exits. With `detectSignIn`,
 * a printed sign-in page becomes a browser interaction (pasted text goes to the command, for
 * CLIs that ask for the final URL) and a printed code a device-code one; anything else stays a
 * terminal the user types into. Closing the scope kills the command.
 */
export const runCliLogin = Effect.fn("CliLogin.runCliLogin")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly pty: PtyAdapter.PtyAdapter["Service"];
  readonly login: CliLoginCommand;
  readonly context: ProviderAuthFlow.ProviderAuthFlowContext;
  readonly detectSignIn: boolean;
}) {
  const exited = yield* Deferred.make<number>();
  const output = yield* Queue.sliding<string>(64);
  const spawn = yield* resolveSpawnCommand(input.login.command, input.login.args, {
    env: input.login.env,
  });
  const process = yield* input.pty
    .spawn({
      ...(spawn.shell
        ? {
            shell: input.login.env.ComSpec ?? input.login.env.COMSPEC ?? "cmd.exe",
            args: ["/d", "/s", "/c", `"${spawn.command}"`],
          }
        : { shell: spawn.command, args: [...spawn.args] }),
      cwd: input.login.cwd,
      cols: 80,
      rows: 24,
      env: input.login.env,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId: input.instanceId,
            operation: "start",
            detail: "Could not open the provider sign-in terminal.",
            cause,
          }),
      ),
    );
  // Kept in the callback so output that arrives just before exit is not lost to the reader.
  let printed = "";
  const detachData = process.onData((data) => {
    printed = (printed + data).slice(-4_096);
    Queue.offerUnsafe(output, data.slice(-16_384));
  });
  const detachExit = process.onExit(({ exitCode }) => {
    Deferred.doneUnsafe(exited, Effect.succeed(exitCode));
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      detachData();
      detachExit();
      try {
        process.kill();
      } catch {}
    }),
  );
  const write = (data: string | Buffer) =>
    Effect.try({
      try: () => process.write(data),
      catch: () =>
        new ProviderSetupError({
          instanceId: input.instanceId,
          operation: "respond",
          detail: "The provider sign-in terminal is no longer available.",
        }),
    });
  let transcript = "";
  let outputOffset = 0;
  let shown: ProviderAuthInteraction | undefined;
  let pressedEnter = false;
  const update = Effect.fnUntraced(function* () {
    const detected = input.detectSignIn ? detectCliSignIn(transcript) : undefined;
    if (detected && !pressedEnter && PRESS_ENTER_PROMPT.test(visibleLines(transcript).join("\n"))) {
      pressedEnter = true;
      yield* write("\r").pipe(Effect.ignore);
    }
    if (detected?.userCode) {
      const next = {
        type: "deviceCode",
        id: "deviceCode",
        url: detected.url,
        userCode: detected.userCode,
      } as const;
      if (
        shown?.type === "deviceCode" &&
        shown.url === next.url &&
        shown.userCode === next.userCode
      )
        return;
      shown = next;
      return yield* input.context.setInteraction(next);
    }
    if (detected) {
      const next = {
        type: "browser",
        id: "browser",
        url: detected.url,
        requiresConsent: false,
        acceptsCallback: true,
      } as const;
      if (shown?.type === "browser" && shown.url === next.url) return;
      shown = next;
      return yield* input.context.setInteraction(next, undefined, (callbackUrl) =>
        write(`${callbackUrl.trim()}\r`),
      );
    }
    shown = { type: "terminal", id: "terminal", output: transcript, outputOffset };
    return yield* input.context.setInteraction(shown, (response) =>
      response.type === "terminal"
        ? Effect.try({
            try: () => {
              if (response.size) process.resize(response.size.cols, response.size.rows);
              if (response.data) process.write(PtyAdapter.ptyInput(response.data, response.binary));
            },
            catch: () =>
              new ProviderSetupError({
                instanceId: input.instanceId,
                operation: "respond",
                detail: "The provider sign-in terminal is no longer available.",
              }),
          })
        : Effect.void,
    );
  });
  yield* update();
  yield* Queue.take(output).pipe(
    Effect.flatMap((data) => {
      outputOffset += data.length;
      transcript = (transcript + data).slice(-16_384);
      return update();
    }),
    Effect.forever,
    Effect.forkScoped,
  );
  if ((yield* Deferred.await(exited)) !== 0)
    return yield* new ProviderSetupError({
      instanceId: input.instanceId,
      operation: "start",
      detail: appendFailureDetail(
        "The provider login command did not finish successfully.",
        lastPrintedLines(printed),
      ),
    });
});

/** Runs a provider CLI command to completion. None when it could not run or timed out. */
export const runCliCommand = Effect.fn("runCliCommand")(function* (
  binaryPath: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
) {
  const spawn = yield* resolveSpawnCommand(binaryPath, args, { env });
  return yield* spawnAndCollect(
    binaryPath,
    ChildProcess.make(spawn.command, spawn.args, { env, shell: spawn.shell }),
  ).pipe(Effect.timeoutOption("30 seconds"), Effect.orElseSucceed(Option.none));
});

export interface CliLoginMethod {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  /** Arguments after the provider's binary, such as `["login"]`. */
  readonly args: ReadonlyArray<string>;
  /** False keeps the whole sign-in in the terminal, for a CLI that stays open after it. */
  readonly detectSignIn?: boolean;
}

type CliRuntime = { readonly binaryPath: string; readonly environment: NodeJS.ProcessEnv };

/**
 * Sign-in for a provider whose CLI owns its credentials: each method runs the CLI's own login
 * command through `runCliLogin`, then `isSignedIn` reads the provider's status again.
 */
export const makeCliLoginAuth = Effect.fn("makeCliLoginAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly credentialBinding: NonNullable<ProviderAuth.ProviderAuthController["credentialBinding"]>;
  /** The CLI and env to run, held for the whole sign-in (a managed runtime stays in place). */
  readonly runtime: Effect.Effect<CliRuntime, never, Scope.Scope>;
  readonly cwd: string;
  /** An effect when the methods depend on what the installed CLI supports. */
  readonly methods:
    | ReadonlyArray<CliLoginMethod>
    | Effect.Effect<ReadonlyArray<CliLoginMethod>, never, ChildProcessSpawner.ChildProcessSpawner>;
  readonly isSignedIn: (
    methodId: string,
  ) => Effect.Effect<boolean, never, ChildProcessSpawner.ChildProcessSpawner>;
  /**
   * Fails unless the credential is confirmed gone. `run` runs the CLI and fails with `detail`
   * unless it exits 0.
   */
  readonly logout: (
    run: (args: ReadonlyArray<string>, detail: string) => Effect.Effect<void, ProviderSetupError>,
  ) => Effect.Effect<void, ProviderSetupError, ChildProcessSpawner.ChildProcessSpawner>;
  /** Runs after every sign-in and sign-out attempt so the snapshot reads the new state. */
  readonly onChanged: Effect.Effect<void>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const withSpawner = Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner);
  const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
  const failure = (operation: string, detail: string) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation, detail });
  const loginMethods = Effect.isEffect(options.methods)
    ? options.methods.pipe(withSpawner)
    : Effect.succeed(options.methods);
  const methods = loginMethods.pipe(
    Effect.map((methods) =>
      methods.map((method): ProviderAuthMethod => ({
        id: method.id,
        name: method.name,
        description: method.description,
        type: "terminal",
      })),
    ),
  );
  const run = (args: ReadonlyArray<string>, detail: string) =>
    Effect.scoped(
      options.runtime.pipe(
        Effect.flatMap(({ binaryPath, environment }) =>
          runCliCommand(binaryPath, args, environment),
        ),
      ),
    ).pipe(
      withSpawner,
      Effect.flatMap((output) =>
        Option.exists(output, (output) => output.code === 0)
          ? Effect.void
          : Effect.fail(failure("logout", detail)),
      ),
    );
  return yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: options.credentialBinding,
    methods: Option.isSome(pty)
      ? methods
      : Effect.fail(
          failure("methods", "Interactive provider login is unavailable on this environment."),
        ),
    authenticate: Effect.fnUntraced(function* (methodId, context) {
      const method = (yield* loginMethods).find((candidate) => candidate.id === methodId);
      if (!method || Option.isNone(pty))
        return yield* failure("start", "The provider did not advertise this sign-in method.");
      const runtime = yield* options.runtime;
      yield* runCliLogin({
        instanceId: options.instanceId,
        pty: pty.value,
        login: {
          command: runtime.binaryPath,
          args: method.args,
          cwd: options.cwd,
          env: runtime.environment,
        },
        context,
        detectSignIn: method.detectSignIn ?? true,
      }).pipe(Effect.scoped);
      yield* context.verifying;
      // Refreshes only once the login command finished; an abandoned sign-in changed nothing.
      const signedIn = yield* options
        .isSignedIn(methodId)
        .pipe(withSpawner, Effect.ensuring(options.onChanged));
      if (!signedIn)
        return yield* failure("verify", "The provider did not save a sign-in for this method.");
    }),
    logout: options.logout(run).pipe(withSpawner, Effect.ensuring(options.onChanged)),
  });
});
