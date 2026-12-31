import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError, type ProviderAuthMethod } from "@t3tools/contracts/providerSetup";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as NodeUtil from "node:util";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeSharedCredentialRefresh } from "./auth.ts";
import * as ProviderAuthFlow from "./providerAuthFlow.ts";
import { spawnAndCollect } from "./snapshotProbe.ts";

const MAX_DETAIL_LENGTH = 500;
const MAX_LOGIN_OUTPUT_LINES = 5;

// The Windows terminal skips a blank line with an absolute cursor move instead of line breaks.
const CURSOR_POSITION = /\u001b\[[\d;]*[Hf]/gu;

const visibleLines = (output: string) =>
  NodeUtil.stripVTControlCharacters(output.replace(CURSOR_POSITION, "\n"))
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
// Other logins mention Enter inside a sentence, where a stray one can end the sign-in (fx).
const PRESS_ENTER_PROMPT = /(?:^|\n)press enter\b[^\n]*$/iu;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);

const OAUTH_QUERY_PARAMS = ["client_id", "code_challenge", "response_type", "user_code"];

function detectCliSignIn(output: string) {
  const text = visibleLines(output).join("\n");
  let authorization: string | undefined;
  let lastUrl: string | undefined;
  for (const [raw] of text.matchAll(URL_PATTERN)) {
    const value = raw.replace(/[.,;:!?)\]}'"]+$/u, "");
    const url = URL.parse(value);
    // A local callback server is where the browser returns, not where sign-in starts.
    if (!url || LOOPBACK_HOSTS.has(url.hostname) || value.length > 16_384) continue;
    lastUrl = value;
    // Pi can print informational links after the authorization page.
    if (
      OAUTH_QUERY_PARAMS.some((param) => url.searchParams.has(param)) ||
      /\/(?:device|verify|activate)(?:\/|$)/iu.test(url.pathname)
    )
      authorization = value;
  }
  const url = authorization ?? lastUrl;
  if (!url) return;
  const userCode = Array.from(text.matchAll(USER_CODE_PATTERN), (match) => match[1]).at(-1);
  return { url, userCode, pressEnter: userCode !== undefined && PRESS_ENTER_PROMPT.test(text) };
}

interface CliLoginCommand {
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
  readonly terminalInstructions?: string | undefined;
  /** Opt in only for terminal diagnostics. OAuth output can contain callback URLs and codes. */
  readonly appendFailureDetail?: (detail: string, reason: string) => string;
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
            // node-pty escapes the quotes inside array arguments, which cmd.exe cannot read.
            args: `/d /s /c "${spawn.command}"`,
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
    if (input.appendFailureDetail) printed = (printed + data).slice(-4_096);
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
  const respond = (action: () => void) =>
    Effect.try({
      try: action,
      catch: () =>
        new ProviderSetupError({
          instanceId: input.instanceId,
          operation: "respond",
          detail: "The provider sign-in terminal is no longer available.",
        }),
    });
  let transcript = input.terminalInstructions ? input.terminalInstructions + "\r\n" : "";
  let outputOffset = transcript.length;
  let shown: ReturnType<typeof detectCliSignIn>;
  let pressedEnter = false;
  // Runs for each PTY chunk inside the login span.
  const update = Effect.fnUntraced(function* () {
    const detected = input.detectSignIn ? detectCliSignIn(transcript) : undefined;
    if (detected?.pressEnter && !pressedEnter) {
      pressedEnter = true;
      yield* respond(() => process.write("\r")).pipe(Effect.ignore);
    }
    if (detected && shown?.url === detected.url && shown.userCode === detected.userCode) return;
    // A spinner (Kiro) pushes the code, then the page, out of the transcript while the login waits.
    if (shown && (!detected || (shown.url === detected.url && !detected.userCode))) return;
    shown = detected;
    if (detected?.userCode) {
      return yield* input.context.setInteraction({
        type: "deviceCode",
        id: "deviceCode",
        url: detected.url,
        userCode: detected.userCode,
      });
    }
    if (detected) {
      return yield* input.context.setInteraction(
        {
          type: "browser",
          id: "browser",
          url: detected.url,
          requiresConsent: false,
          acceptsCallback: true,
        },
        undefined,
        (callbackUrl) => respond(() => process.write(callbackUrl.trim() + "\r")),
      );
    }
    return yield* input.context.setInteraction(
      { type: "terminal", id: "terminal", output: transcript, outputOffset },
      (response) =>
        respond(() => {
          if (response.type !== "terminal") return;
          if (response.size) process.resize(response.size.cols, response.size.rows);
          if (response.data) process.write(PtyAdapter.ptyInput(response.data, response.binary));
        }),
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
  if ((yield* Deferred.await(exited)) !== 0) {
    const detail = "The provider login command did not finish successfully.";
    return yield* new ProviderSetupError({
      instanceId: input.instanceId,
      operation: "start",
      detail: input.appendFailureDetail?.(detail, lastPrintedLines(printed)) ?? detail,
    });
  }
});

/** Runs a provider CLI command to completion. None when it could not run or timed out. */
export const runCliCommand = Effect.fn("runCliCommand")(function* (
  binaryPath: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  timeoutMs = 30_000,
) {
  const spawn = yield* resolveSpawnCommand(binaryPath, args, { env });
  return yield* spawnAndCollect(
    binaryPath,
    ChildProcess.make(spawn.command, spawn.args, { env, shell: spawn.shell }),
  ).pipe(Effect.timeoutOption(timeoutMs), Effect.orElseSucceed(Option.none));
});

interface CliLoginMethod {
  readonly id: string;
  readonly name: string;
  /** Resolve CLI capabilities only when starting this sign-in. */
  readonly login: Effect.Effect<
    { readonly args: ReadonlyArray<string>; readonly terminalInstructions?: string },
    never,
    ChildProcessSpawner.ChildProcessSpawner
  >;
}

export const makeCliLoginAuth = Effect.fn("CliLogin.makeCliLoginAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly credentialKey: string;
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly methods: ReadonlyArray<CliLoginMethod>;
  readonly isSignedIn: (
    methodId: string,
  ) => Effect.Effect<boolean, never, ChildProcessSpawner.ChildProcessSpawner>;
  readonly logoutCommands: Effect.Effect<
    ReadonlyArray<{ readonly args: ReadonlyArray<string>; readonly detail: string }>,
    ProviderSetupError,
    ChildProcessSpawner.ChildProcessSpawner
  >;
  readonly onChanged: Effect.Effect<void>;
}) {
  const { instanceId } = options;
  const refresh = yield* makeSharedCredentialRefresh(options.credentialKey, options.onChanged);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const withSpawner = Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner);
  const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
  const methods = options.methods.map(({ id, name }): ProviderAuthMethod => ({
    id,
    name,
    description: null,
    type: "terminal",
  }));
  return yield* ProviderAuthFlow.make({
    instanceId,
    credentialBinding: { owner: "provider", key: options.credentialKey },
    methods: Option.isSome(pty)
      ? Effect.succeed(methods)
      : Effect.fail(
          new ProviderSetupError({
            instanceId,
            operation: "methods",
            detail: "Interactive provider login is unavailable on this environment.",
          }),
        ),
    authenticate: Effect.fn("CliLogin.authenticate")(function* (methodId, context) {
      const method = options.methods.find((candidate) => candidate.id === methodId);
      if (!method || Option.isNone(pty))
        return yield* new ProviderSetupError({
          instanceId,
          operation: "start",
          detail: "The provider did not advertise this sign-in method.",
        });
      const login = yield* method.login.pipe(withSpawner);
      yield* runCliLogin({
        instanceId,
        pty: pty.value,
        login: {
          command: options.binaryPath,
          args: login.args,
          cwd: options.cwd,
          env: options.environment,
        },
        context,
        detectSignIn: login.terminalInstructions === undefined,
        terminalInstructions: login.terminalInstructions,
      }).pipe(Effect.scoped);
      yield* context.verifying;
      const signedIn = yield* options
        .isSignedIn(methodId)
        .pipe(withSpawner, Effect.ensuring(refresh));
      if (!signedIn)
        return yield* new ProviderSetupError({
          instanceId,
          operation: "verify",
          detail: "The provider did not save a sign-in for this method.",
        });
    }),
    logout: Effect.fn("CliLogin.logout")(function* (stopSessions) {
      const selected = yield* options.logoutCommands;
      if (selected.length === 0)
        return yield* new ProviderSetupError({
          instanceId,
          operation: "logout",
          detail: "No account to sign out of. Manage API keys and custom providers in the CLI.",
        });
      yield* stopSessions;
      // While the sessions stopped, a key may have been saved or another account signed in.
      yield* options.logoutCommands.pipe(
        Effect.map((found) =>
          found.filter(({ args }) =>
            selected.some((command) => command.args.join(" ") === args.join(" ")),
          ),
        ),
        Effect.filterOrFail(
          (commands) => commands.length > 0,
          () =>
            new ProviderSetupError({
              instanceId,
              operation: "logout",
              detail: "The account changed in the meantime, so nothing was signed out.",
            }),
        ),
        Effect.flatMap(
          Effect.forEach(
            ({ args, detail }) =>
              runCliCommand(options.binaryPath, args, options.environment).pipe(
                Effect.filterOrFail(
                  (result) => Option.exists(result, (output) => output.code === 0),
                  () => new ProviderSetupError({ instanceId, operation: "logout", detail }),
                ),
              ),
            { discard: true },
          ),
        ),
        Effect.ensuring(refresh),
      );
    }, withSpawner),
  });
});
