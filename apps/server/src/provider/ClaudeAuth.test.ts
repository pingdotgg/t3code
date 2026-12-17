import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type ProviderAuthState, ProviderInstanceId } from "@t3tools/contracts";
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
    environment: { PATH: "/usr/bin:/bin", HOME: dir },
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

  it.live(
    "accepts a pasted auth code in server mode when the opened URL uses a code callback",
    () =>
      Effect.gen(function* () {
        const { fs, dir, controller, waiting, finished } = yield* makeHarness({
          openedUrl: OPENED_CODE_URL,
          browserFlags: "--new-tab",
        });
        yield* controller.start(owner, Effect.void, undefined, undefined, "server");
        const prompt = yield* waiting;
        assert.deepInclude(prompt.interaction, {
          type: "browser",
          url: OPENED_CODE_URL,
          acceptsCallback: true,
          callbackKind: "code",
        });
        yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: "good-code" });
        assert.strictEqual((yield* finished).phase, "succeeded");
        assert.strictEqual(yield* fs.readFileString(`${dir}/received`), "good-code");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "falls back to the printed URL and accepts a code when server mode never invokes $BROWSER",
    () =>
      Effect.gen(function* () {
        const { fs, dir, controller, waiting, finished } = yield* makeHarness({
          skipBrowser: true,
          printedLine: `\u001b[36mVisit: ${PRINTED_URL}\u001b[0m`,
        });
        yield* controller.start(owner, Effect.void, undefined, undefined, "server");
        const prompt = yield* waiting;
        assert.deepInclude(prompt.interaction, {
          type: "browser",
          url: PRINTED_URL,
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
    assert.isTrue(claudeSignInUsesLoopbackCallback(OPENED_URL));
    for (const loopbackUrl of [
      "https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Fcb",
      "https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2F%5B%3A%3A1%5D%3A54321%2Fcb",
      "https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost.%3A54321%2Fcb",
    ]) {
      assert.isTrue(claudeSignInUsesLoopbackCallback(loopbackUrl));
    }
    for (const codeUrl of [
      "https://claude.ai/oauth/authorize?redirect_uri=https%3A%2F%2Fconsole.anthropic.com%2Foauth%2Fcode%2Fcallback",
      "https://claude.ai/oauth/authorize?redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback",
      "https://claude.ai/oauth/authorize?redirect_uri=https%3A%2F%2Flocalhost%3A40123%2Fcallback",
      "https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A0%2Fcallback",
      "https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Fuser%3Apass%40localhost%3A40123%2Fcallback",
      "https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost.evil.test%3A40123%2Fcallback",
      PRINTED_URL,
    ]) {
      assert.isFalse(claudeSignInUsesLoopbackCallback(codeUrl));
    }
    assert.strictEqual(
      extractClaudeSignInUrl(`\u001b[4mOpen (${PRINTED_URL}).\u001b[0m`),
      PRINTED_URL,
    );
  });
});
