import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  claudeSignInUrl,
  claudeSignInUsesLoopbackCallback,
  extractClaudeSignInUrl,
  makeClaudeAuth,
} from "./ClaudeAuth.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const owner = "session-1";
const PRINTED_URL = "https://claude.ai/oauth/authorize?abc123";
const OPENED_URL =
  "https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A40123%2Fcallback&state=s";
const OPENED_CODE_URL =
  "https://claude.ai/oauth/authorize?code=true&redirect_uri=https%3A%2F%2Fconsole.anthropic.com%2Foauth%2Fcode%2Fcallback&state=s";

// Mirrors `claude auth` 2.1.337 over pipes: a link, a prompt, then the code on stdin.
// In "browser" mode it opens $BROWSER and waits for the localhost callback, a FIFO here.
const fakeClaude = (
  dir: string,
  options: {
    readonly openedUrl?: string;
    readonly skipBrowser?: boolean;
    readonly browserFlags?: string;
    readonly printedLine?: string;
  } = {},
) => `#!/bin/sh
dir='${dir}'
case "$1 $2" in
"auth login")
  echo "$3" > "$dir/method"
  echo $$ > "$dir/pid"
  echo "Opening browser to sign in…"
  ${options.skipBrowser ? ":" : `if [ -n "$BROWSER" ] && [ "$BROWSER" != true ]; then "$BROWSER" ${options.browserFlags ?? ""} '${options.openedUrl ?? OPENED_URL}'; fi`}
  echo "If the browser didn't open, visit:"
  printf '%s\\n' '${options.printedLine ?? PRINTED_URL}'
  printf 'Paste code here if prompted > '
  if [ -e "$dir/callback" ]; then
    read -r done < "$dir/callback"
  else
    IFS= read -r code || { echo "Input ended before a code was pasted."; exit 1; }
    printf '%s' "$code" > "$dir/received"
    [ "$code" = good-code ] || exit 1
  fi
  touch "$dir/signed-in"
  echo "Login successful."
  ;;
"auth status")
  if [ -e "$dir/signed-in" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0; fi
  echo '{"loggedIn":false,"authMethod":"none"}'; exit 1
  ;;
"auth logout") rm -f "$dir/signed-in" ;;
esac
`;

const makeHarness = Effect.fn("ClaudeAuth.test.makeHarness")(function* (
  options: {
    readonly statusSaysSignedOut?: boolean;
    readonly oauthToken?: string;
    readonly launchArgs?: string;
    readonly customHome?: boolean;
    readonly openedUrl?: string;
    readonly skipBrowser?: boolean;
    readonly browserFlags?: string;
    readonly printedLine?: string;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-auth-" });
  const binaryPath = `${dir}/claude`;
  const script = fakeClaude(dir, options);
  yield* fs.writeFileString(
    binaryPath,
    options.statusSaysSignedOut ? script.replace('touch "$dir/signed-in"', ":") : script,
    { mode: 0o755 },
  );
  let changes = 0;
  const controller = yield* makeClaudeAuth({
    instanceId: ProviderInstanceId.make("claudeAgent"),
    credentialKey: `claude:home:${dir}`,
    binaryPath,
    launchArgs: options.launchArgs ?? "",
    environment: {
      PATH: "/usr/bin:/bin",
      HOME: dir,
      CLAUDE_CONFIG_DIR: options.customHome ? dir : undefined,
      CLAUDE_CODE_OAUTH_TOKEN: options.oauthToken,
    },
    onChanged: Effect.sync(() => {
      changes++;
    }),
  }).pipe(Effect.provideService(HostProcess.HomeDirectory, dir));
  const waitFor = (predicate: (state: ProviderAuthState) => boolean) =>
    controller
      .subscribe(owner)
      .pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow));
  const finished = waitFor(
    (state) =>
      state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled",
  );
  const waiting = waitFor((state) => state.phase === "waiting");
  return { fs, dir, controller, waiting, finished, changes: () => changes };
});

// The fixtures are /bin/sh scripts.
describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("Claude Code sign-in", () => {
  it.live("passes the pasted code to the CLI and checks auth status", () =>
    Effect.gen(function* () {
      const { fs, dir, controller, waiting, finished, changes } = yield* makeHarness();
      yield* controller.start(owner, Effect.void, "console", undefined, "client");
      const prompt = yield* waiting;
      assert.deepInclude(prompt.interaction, {
        type: "browser",
        url: PRINTED_URL,
        acceptsCallback: true,
        callbackKind: "code",
      });
      yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: " good-code " });
      assert.strictEqual((yield* finished).phase, "succeeded");
      assert.strictEqual(yield* fs.readFileString(`${dir}/received`), "good-code");
      assert.strictEqual((yield* fs.readFileString(`${dir}/method`)).trim(), "--console");
      assert.strictEqual(changes(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("finishes through the localhost callback when the browser runs on this machine", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { fs, dir, controller, waiting, finished } = yield* makeHarness();
      yield* spawner.exitCode(ChildProcess.make("mkfifo", [`${dir}/callback`]));
      yield* controller.start(owner, Effect.void, undefined, undefined, "server");
      const prompt = yield* waiting;
      assert.deepInclude(prompt.interaction, { url: OPENED_URL, acceptsCallback: false });
      // The browser follows the link and claude.ai redirects to the CLI's own listener.
      yield* fs.writeFileString(`${dir}/callback`, "done\n");
      assert.strictEqual((yield* finished).phase, "succeeded");
      assert.strictEqual((yield* fs.readFileString(`${dir}/method`)).trim(), "--claudeai");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live.each([
    {
      label: "opened URL uses a code callback (with $BROWSER flags)",
      options: { openedUrl: OPENED_CODE_URL, browserFlags: "--new-tab" },
      expectedUrl: OPENED_CODE_URL,
    },
    {
      label: "CLI skips $BROWSER and prints an ANSI-wrapped link",
      options: { skipBrowser: true, printedLine: `\u001b[36mVisit: ${PRINTED_URL}\u001b[0m` },
      expectedUrl: PRINTED_URL,
    },
  ])("accepts a pasted auth code in server mode when $label", ({ options, expectedUrl }) =>
    Effect.gen(function* () {
      const { fs, dir, controller, waiting, finished } = yield* makeHarness(options);
      yield* controller.start(owner, Effect.void, undefined, undefined, "server");
      const prompt = yield* waiting;
      assert.deepInclude(prompt.interaction, {
        type: "browser",
        url: expectedUrl,
        acceptsCallback: true,
        callbackKind: "code",
      });
      yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: "good-code" });
      assert.strictEqual((yield* finished).phase, "succeeded");
      assert.strictEqual(yield* fs.readFileString(`${dir}/received`), "good-code");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("fails without echoing a rejected code", () =>
    Effect.gen(function* () {
      const { controller, waiting, finished, changes } = yield* makeHarness();
      yield* controller.start(owner, Effect.void, "claudeai", undefined, "client");
      const prompt = yield* waiting;
      const malformed = yield* Effect.flip(
        controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: "secret code-123" }),
      );
      assert.notInclude(malformed.detail, "secret");
      yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: "secret-code-123" });
      const done = yield* finished;
      assert.strictEqual(done.phase, "failed");
      assert.notInclude(JSON.stringify(done), "secret-code-123");
      // The CLI ran to the end, so the provider re-probes even though sign-in failed.
      assert.strictEqual(changes(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("fails when the CLI exits 0 but auth status is signed out", () =>
    Effect.gen(function* () {
      const { controller, waiting, finished } = yield* makeHarness({ statusSaysSignedOut: true });
      yield* controller.start(owner, Effect.void, "claudeai", undefined, "client");
      const prompt = yield* waiting;
      yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: "good-code" });
      const done = yield* finished;
      assert.strictEqual(done.phase, "failed");
      assert.include(done.message, "did not report a signed-in account");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("cancel stops the CLI", () =>
    Effect.gen(function* () {
      const { fs, dir, controller, waiting, changes } = yield* makeHarness();
      yield* controller.start(owner, Effect.void, "claudeai", undefined, "client");
      const prompt = yield* waiting;
      const pid = Number((yield* fs.readFileString(`${dir}/pid`)).trim());
      assert.strictEqual((yield* controller.cancel(owner, prompt.flowId!)).phase, "cancelled");
      assert.throws(() => process.kill(pid, 0));
      // The stopped CLI may have saved an account, so the provider re-probes.
      assert.strictEqual(changes(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live.each(["environment", "settings", "launch", "managed"])(
    "checks the %s token before each sign-in or logout without stopping sessions",
    (source) =>
      Effect.gen(function* () {
        const oauthToken = "private-token-fixture";
        const { fs, dir, controller, changes } = yield* makeHarness({
          customHome: source === "settings",
          ...(source === "environment" ? { oauthToken } : {}),
          launchArgs: source === "launch" ? "--settings ~/launch.json" : "",
        });
        const configDir = source === "settings" ? dir : `${dir}/.claude`;
        if (configDir !== dir) yield* fs.makeDirectory(configDir);
        const file = source === "managed" ? "remote-settings.json" : "settings.json";
        const settings = source === "launch" ? `${dir}/launch.json` : `${configDir}/${file}`;
        const writeEnv = (env: Record<string, string>) =>
          fs.writeFileString(settings, JSON.stringify({ env }));
        if (source !== "environment") yield* writeEnv({ CLAUDE_CODE_OAUTH_TOKEN: oauthToken });
        yield* fs.writeFileString(`${dir}/signed-in`, "");
        let stopped = false;
        const stopSessions = Effect.sync(() => {
          stopped = true;
        });
        const signIn = yield* Effect.flip(controller.start(owner, stopSessions, "claudeai"));
        assert.include(signIn.detail, "CLAUDE_CODE_OAUTH_TOKEN");
        if (source === "launch" || source === "managed") {
          yield* fs.writeFileString(
            `${configDir}/settings.json`,
            JSON.stringify({
              env: { CLAUDE_CODE_OAUTH_TOKEN: oauthToken, ANTHROPIC_AUTH_TOKEN: "" },
            }),
          );
        }
        // The settings case now has only a bearer token. It must still protect the login.
        yield* writeEnv({ ANTHROPIC_AUTH_TOKEN: "private-bearer" });
        const signOut = yield* Effect.flip(controller.logout(stopSessions));
        assert.include(signOut.detail, "ANTHROPIC_AUTH_TOKEN");
        assert.notInclude(JSON.stringify([signIn, signOut]), "private-");
        assert.isFalse(stopped);
        assert.isFalse(yield* fs.exists(`${dir}/method`));
        assert.isTrue(yield* fs.exists(`${dir}/signed-in`));
        assert.strictEqual(changes(), 0);

        // An explicit empty value masks a lower-priority token.
        if (source === "settings") yield* fs.remove(settings);
        else yield* writeEnv({ CLAUDE_CODE_OAUTH_TOKEN: "" });
        yield* controller.logout(stopSessions);
        assert.isTrue(stopped);
        assert.isFalse(yield* fs.exists(`${dir}/signed-in`));
        assert.strictEqual(changes(), 1);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("keeps the login intact when provider launch settings cannot be read", () =>
    Effect.gen(function* () {
      const { fs, dir, controller } = yield* makeHarness({
        launchArgs: "--settings ~/private-missing.json",
      });
      yield* fs.writeFileString(`${dir}/signed-in`, "");
      const error = yield* Effect.flip(controller.logout(Effect.die("must not stop sessions")));
      assert.include(error.detail, "--settings");
      assert.notInclude(JSON.stringify(error), "private-missing");
      assert.isTrue(yield* fs.exists(`${dir}/signed-in`));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("logout runs the CLI's own logout", () =>
    Effect.gen(function* () {
      const { fs, dir, controller, changes } = yield* makeHarness();
      yield* fs.writeFileString(`${dir}/signed-in`, "");
      const state = yield* controller.logout(Effect.void);
      assert.strictEqual(state.message, "Signed out of Claude Code.");
      assert.isFalse(yield* fs.exists(`${dir}/signed-in`));
      assert.strictEqual(changes(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it("accepts only Anthropic sign-in links", () => {
    assert.strictEqual(claudeSignInUrl(PRINTED_URL), PRINTED_URL);
    assert.strictEqual(claudeSignInUrl(OPENED_URL), OPENED_URL);
    for (const url of [
      "http://claude.ai/oauth/authorize",
      "https://claude.ai.evil.test/oauth",
      "https://user:pass@claude.ai/oauth",
      "javascript:alert(1)",
    ]) {
      assert.isUndefined(claudeSignInUrl(url));
    }
  });

  it("detects whether a Claude sign-in URL uses a loopback callback or a code page", () => {
    const withRedirect = (uri: string) =>
      `https://claude.ai/oauth/authorize?redirect_uri=${encodeURIComponent(uri)}`;
    assert.isTrue(claudeSignInUsesLoopbackCallback(OPENED_URL));
    for (const uri of [
      "http://127.0.0.1:54321/cb",
      "http://[::1]:54321/cb",
      "http://localhost.:54321/cb",
    ]) {
      assert.isTrue(claudeSignInUsesLoopbackCallback(withRedirect(uri)));
    }
    for (const uri of [
      "https://console.anthropic.com/oauth/code/callback",
      "https://platform.claude.com/oauth/code/callback",
      "https://localhost:40123/callback",
      "http://localhost:0/callback",
      "http://user:pass@localhost:40123/callback",
      "http://localhost.evil.test:40123/callback",
    ]) {
      assert.isFalse(claudeSignInUsesLoopbackCallback(withRedirect(uri)));
    }
    assert.isFalse(claudeSignInUsesLoopbackCallback(PRINTED_URL));
    assert.strictEqual(
      extractClaudeSignInUrl(`\u001b[4mOpen (${PRINTED_URL}).\u001b[0m`),
      PRINTED_URL,
    );
  });
});
