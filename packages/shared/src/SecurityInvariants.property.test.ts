import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeUtil from "node:util";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  createAdvertisedEndpoint,
  deriveWsBaseUrl,
  normalizeHttpBaseUrl,
} from "./advertisedEndpoint.ts";
import * as HostProcess from "./HostProcess.ts";
import {
  OtelSignal,
  isCiEnvironment,
  load as loadOtelEnvironment,
  none as noneOtelEnvironment,
  resolveSignalEndpoint,
  type OtelEnvironment,
  type SignalName,
} from "./otelEnvironment.ts";
import {
  buildPairingAppLink,
  getPairingTokenFromUrl,
  readPairingAppLink,
  resolveRemotePairingTarget,
  setPairingTokenOnUrl,
  stripPairingTokenFromUrl,
} from "./remote.ts";
import {
  CommandResolutionCache,
  SpawnExecutableResolution,
  isUnsafeWindowsShimArgument,
  mergePathValues,
  pathSetup,
  pathSetupCommand,
  resolveCommandPath,
  resolveSpawnCommand,
  setWindowsPath,
} from "./shell.ts";
import {
  TERMINAL_PALETTES,
  terminalOutputCollapseRedraws,
  terminalOutputPlainText,
  terminalOutputSpans,
} from "./terminalOutput.ts";
import { arb, forAll, type Arbitrary } from "./testing/propertyCheck.ts";

const SAFE_URL_TOKEN_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789-_";

const blankOrSpaceArb = arb.constantFrom(undefined, "", " ", "\t", "  \n ");
const httpHostArb = arb.constantFrom(
  "collector.example.com:4318",
  "otel.internal:4317",
  "127.0.0.1:4318",
  "[::1]:4318",
);

const httpUrlArb = arb.map(
  arb.record({
    scheme: arb.constantFrom("http", "https"),
    host: httpHostArb,
    path: arb.constantFrom("", "/", "/v1/traces", "/ingest/otlp"),
    query: arb.constantFrom("", "?env=prod", "?api_key=secret-query-val"),
  }),
  ({ scheme, host, path, query }) => `${scheme}://${host}${path}${query}`,
);

const bareCommandArb = arb.constantFrom(
  "codex",
  "claude",
  "git",
  "node",
  "tailscale",
  "bun",
  "opencode",
  "tool.exe",
  "tool.cmd",
  "tool.bat",
);

const relativeWinPathEntryArb = arb.constantFrom(
  "",
  ".",
  "..",
  "./bin",
  ".\\bin",
  "scripts",
  "node_modules\\.bin",
  "C:relative",
  "  ",
  '""',
  '".\\quoted"',
);

const safeAnsiTextArb = arb.array(
  arb.constantFrom(
    "hello",
    "world",
    " 🚀",
    "👨‍👩‍👧‍👦",
    "é",
    "\n",
    "\r\n",
    "\rprogress 10%",
    "\rprogress 100%",
    "\x1b[31m",
    "\x1b[32m",
    "\x1b[0;1;38;5;196m",
    "\x1b[38;2;12;34;56m",
    "\x1b[0m",
    "\x1b[39m",
    "error: division by zero",
  ),
  { minLength: 1, maxLength: 18 },
);

const forAllEffect = <T, E, R>(
  arbitrary: Arbitrary<T>,
  property: (value: T) => Effect.Effect<void, E, R>,
  options: { readonly runs: number; readonly seed: number },
): Effect.Effect<void, E, R> =>
  Effect.gen(function* () {
    const inputs: Array<T> = [];
    forAll(
      arbitrary,
      (value) => {
        inputs.push(value);
      },
      options,
    );
    for (const input of inputs) {
      yield* property(input);
    }
  });

describe("packages/shared security invariants (property-based)", () => {
  it("resolveSignalEndpoint never forwards T3CODE_OTLP_HEADERS to saved settings or bootstrap fallback URLs", () => {
    const signalNameArb = arb.constantFrom<SignalName>("traces", "metrics", "logs");
    const urlChoiceArb = arb.oneOf<string | undefined>(
      blankOrSpaceArb,
      arb.map(httpUrlArb, (value): string | undefined => value),
    );
    const headerValArb = arb.string({
      minLength: 8,
      maxLength: 24,
      alphabet: SAFE_URL_TOKEN_ALPHABET,
    });

    forAll(
      arb.record({
        disabled: arb.boolean(),
        signalName: signalNameArb,
        otelKind: arb.constantFrom<"unset" | "off" | "export">("unset", "off", "export"),
        t3Url: urlChoiceArb,
        bootstrapUrl: urlChoiceArb,
        settingsUrl: urlChoiceArb,
        sameUrlTrick: arb.boolean(),
        secretHeader: headerValArb,
        otelHeader: headerValArb,
      }),
      (input) => {
        const effectiveBootstrap =
          input.sameUrlTrick && input.t3Url?.trim() ? input.t3Url : input.bootstrapUrl;
        const effectiveSettings =
          input.sameUrlTrick && input.t3Url?.trim() ? input.t3Url : input.settingsUrl;

        const signalValue =
          input.otelKind === "unset"
            ? OtelSignal.Unset()
            : input.otelKind === "off"
              ? OtelSignal.Off()
              : OtelSignal.Export({
                  url: "https://operator-otel.example.com/v1/traces",
                  variable: "OTEL_EXPORTER_OTLP_ENDPOINT",
                  protocol: "http/protobuf",
                  headers: { "x-otel-key": input.otelHeader },
                });

        const otel: OtelEnvironment = {
          ...noneOtelEnvironment,
          disabled: input.disabled,
          [input.signalName]: signalValue,
        };

        const t3Headers = { authorization: `Bearer ${input.secretHeader}` };
        const resolved = resolveSignalEndpoint(
          otel,
          input.signalName,
          {
            url: input.t3Url,
            export: {
              protocol: "http/json",
              headers: t3Headers,
              exportIntervalMs: 5000,
            },
          },
          {
            bootstrapUrl: effectiveBootstrap,
            settingsUrl: effectiveSettings,
          },
        );

        if (input.disabled) {
          assert.isUndefined(resolved);
          return;
        }

        const hasT3Url = (input.t3Url?.trim() ?? "") !== "";
        if (hasT3Url) {
          assert.equal(resolved?.source, "environment");
          assert.deepEqual(resolved?.export.headers, t3Headers);
          return;
        }

        if (input.otelKind === "off") {
          assert.isUndefined(resolved);
          return;
        }

        if (input.otelKind === "export") {
          assert.equal(resolved?.source, "environment");
          assert.deepEqual(resolved?.export.headers, { "x-otel-key": input.otelHeader });
          return;
        }

        const bootTrimmed = effectiveBootstrap?.trim() ?? "";
        const settingsTrimmed = effectiveSettings?.trim() ?? "";
        if (bootTrimmed === "" && settingsTrimmed === "") {
          assert.isUndefined(resolved);
          return;
        }

        // Fallback endpoints must never inherit T3CODE_OTLP_HEADERS (commit f36718ee21).
        assert.isDefined(resolved);
        assert.isUndefined(resolved?.export.headers);
        assert.equal(
          resolved?.source,
          resolved?.url === settingsTrimmed ? "settings" : "bootstrap",
        );
      },
      { runs: 200, seed: 0x1001 },
    );
  });

  it.effect(
    "loadOtelEnvironment never leaks query/attribute credentials in warnings on invalid inputs",
    () =>
      forAllEffect(
        arb.record({
          secret: arb.string({ minLength: 10, maxLength: 20, alphabet: SAFE_URL_TOKEN_ALPHABET }),
          badScheme: arb.constantFrom("ftp://", "file://", "not-a-url", "javascript:"),
          badAttrSuffix: arb.constantFrom("broken=%zz", "bad=%2", "invalid=%E0%A4%A"),
        }),
        ({ secret, badScheme, badAttrSuffix }) =>
          Effect.gen(function* () {
            const env = {
              OTEL_EXPORTER_OTLP_ENDPOINT: `${badScheme}collector.example.com/path?api_key=${secret}`,
              OTEL_RESOURCE_ATTRIBUTES: `auth_token=${secret},${badAttrSuffix}`,
            };
            const resolved = yield* loadOtelEnvironment.pipe(
              Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
            );
            assert.equal(resolved.traces._tag, "Off");
            assert.equal(resolved.metrics._tag, "Off");
            assert.equal(resolved.logs._tag, "Off");
            assert.isAtLeast(resolved.warnings.length, 2);
            for (const warning of resolved.warnings) {
              assert.notInclude(warning, secret);
            }
          }),
        { runs: 100, seed: 0x1002 },
      ),
  );

  it("isCiEnvironment treats empty/false/0 CI flags as non-CI and active flags as CI", () => {
    const ciVars = ["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "CIRCLECI"] as const;
    forAll(
      arb.record({
        varName: arb.constantFrom(...ciVars),
        value: arb.constantFrom(undefined, "", "  ", "false", "FALSE", "0", "true", "1", "yes"),
      }),
      ({ varName, value }) => {
        const env: Record<string, string | undefined> = { [varName]: value };
        const trimmed = value?.trim().toLowerCase();
        const expected =
          trimmed !== undefined && trimmed !== "" && trimmed !== "false" && trimmed !== "0";
        assert.equal(isCiEnvironment(env), expected);
      },
      { runs: 150, seed: 0x1003 },
    );
  });

  it.effect(
    "Windows resolveSpawnCommand fails closed on unresolved bare commands instead of falling back to cwd",
    () =>
      forAllEffect(
        arb.record({
          command: bareCommandArb,
          args: arb.array(arb.string({ minLength: 0, maxLength: 16 }), {
            minLength: 0,
            maxLength: 5,
          }),
          relEntries: arb.array(relativeWinPathEntryArb, { minLength: 1, maxLength: 5 }),
          absMissingDir: arb.constantFrom("C:\\NonExistentToolDir", "D:\\Missing\\Bin"),
        }),
        ({ command, args, relEntries, absMissingDir }) =>
          Effect.gen(function* () {
            const pathValue = [...relEntries, absMissingDir].join(";");
            const env: NodeJS.ProcessEnv = { PATH: pathValue, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
            const layer = Layer.mergeAll(
              NodeServices.layer,
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.succeed(HostProcess.Environment, env),
              Layer.succeed(CommandResolutionCache, new Map()),
              Layer.succeed(SpawnExecutableResolution, () => undefined),
            );

            const exit = yield* Effect.exit(resolveSpawnCommand(command, args, { env })).pipe(
              Effect.provide(layer),
            );
            assert.isTrue(Exit.isFailure(exit));
          }),
        { runs: 150, seed: 0x2001 },
      ),
  );

  it.effect(
    "Windows resolveCommandPath never resolves a bare command through relative PATH entries",
    () =>
      forAllEffect(
        arb.record({
          command: arb.constantFrom("codex", "git", "claude", "node", "helper"),
          relEntries: arb.array(relativeWinPathEntryArb, { minLength: 1, maxLength: 6 }),
        }),
        ({ command, relEntries }) =>
          Effect.gen(function* () {
            const pathValue = relEntries.join(";");
            const env: NodeJS.ProcessEnv = { PATH: pathValue, PATHEXT: ".EXE;.CMD;.BAT" };
            const fakeFs = FileSystem.makeNoop({
              stat: () =>
                Effect.succeed({
                  type: "File",
                  size: 100 as never,
                  mtime: undefined as never,
                  atime: undefined as never,
                  birthtime: undefined as never,
                  dev: 1 as never,
                  ino: undefined as never,
                  mode: 0o755,
                  nlink: undefined as never,
                  uid: undefined as never,
                  gid: undefined as never,
                  rdev: undefined as never,
                  blksize: undefined as never,
                  blocks: undefined as never,
                }),
              readDirectory: () => Effect.succeed([`${command}.exe`, `${command}.cmd`]),
            });
            const layer = Layer.mergeAll(
              Layer.succeed(FileSystem.FileSystem, fakeFs),
              Path.layer,
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.succeed(HostProcess.Environment, env),
              Layer.succeed(CommandResolutionCache, new Map()),
            );

            const resolved = yield* resolveCommandPath(command, { env }).pipe(
              Effect.provide(layer),
            );
            assert.isNull(resolved);
          }),
        { runs: 150, seed: 0x2002 },
      ),
  );

  it.effect(
    "Windows .cmd/.bat spawns always enable shell with empty args and preserve safe argument invariants",
    () =>
      forAllEffect(
        arb.record({
          ext: arb.constantFrom(".cmd", ".CMD", ".bat", ".BAT"),
          args: arb.array(
            arb.oneOf(
              arb.string({ minLength: 0, maxLength: 16 }),
              arb.constantFrom(
                "hello world",
                'a"b',
                "trailing\\",
                "& calc.exe",
                "foo|bar",
                "%TEMP%",
              ),
            ),
            { minLength: 0, maxLength: 4 },
          ),
        }),
        ({ ext, args }) =>
          Effect.gen(function* () {
            const resolvedBinary = `C:\\Program Files\\Tool\\cli${ext}`;
            const env: NodeJS.ProcessEnv = { PATH: "C:\\Program Files\\Tool" };
            const layer = Layer.mergeAll(
              NodeServices.layer,
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.succeed(HostProcess.Environment, env),
              Layer.succeed(CommandResolutionCache, new Map()),
              Layer.succeed(SpawnExecutableResolution, () => resolvedBinary),
            );

            const resolved = yield* resolveSpawnCommand("cli", args, { env }).pipe(
              Effect.provide(layer),
            );
            assert.isTrue(resolved.shell);
            assert.deepEqual(resolved.args, []);
            assert.isAbove(resolved.command.length, 0);
          }),
        { runs: 120, seed: 0x2003 },
      ),
  );

  it("isUnsafeWindowsShimArgument and pathSetup fail closed on control chars, quotes, relative paths, and Windows", () => {
    forAll(
      arb.record({
        safePrefix: arb.string({
          minLength: 0,
          maxLength: 12,
          alphabet: "abcdefghijklmnopqrstuvwxyz0123456789-_./",
        }),
        unsafeChar: arb.constantFrom("\u0000", "\n", "\r", "\t", "\u001b", "\u007f", '"'),
        injectUnsafe: arb.boolean(),
      }),
      ({ safePrefix, unsafeChar, injectUnsafe }) => {
        const value = injectUnsafe ? `${safePrefix}${unsafeChar}rest` : safePrefix;
        assert.equal(isUnsafeWindowsShimArgument(value), injectUnsafe);
      },
      { runs: 200, seed: 0x2004 },
    );

    forAll(
      arb.record({
        platform: arb.constantFrom<NodeJS.Platform>("darwin", "linux", "win32"),
        shell: arb.constantFrom("/bin/zsh", "/bin/bash", "/usr/bin/fish", "/bin/sh", undefined),
        directory: arb.constantFrom(
          "/Users/dev/.local/bin",
          "relative/bin",
          "/tmp/bad dir",
          "/tmp/bad;rm",
          "/tmp/$(whoami)",
          "/tmp/quote'dir",
        ),
        zdotdir: arb.constantFrom(undefined, "/Users/dev/.zsh", "relative-zdot", "/bad;dir"),
        configHome: arb.constantFrom(undefined, "/Users/dev/.config", "rel/cfg", "/bad$cfg"),
      }),
      ({ platform, shell, directory, zdotdir, configHome }) => {
        const setup = pathSetup({
          directory,
          home: "/Users/dev",
          shell,
          platform,
          zdotdir,
          configHome,
        });
        const cmd = pathSetupCommand({
          directory,
          home: "/Users/dev",
          shell,
          platform,
          zdotdir,
          configHome,
        });

        const safeDir = directory.startsWith("/") && /^[\w./-]+$/.test(directory);
        const safeZdot =
          zdotdir === undefined || (zdotdir.startsWith("/") && /^[\w./-]+$/.test(zdotdir));
        const safeCfg =
          configHome === undefined || (configHome.startsWith("/") && /^[\w./-]+$/.test(configHome));
        const shellName = shell?.split("/").pop();
        const supportedShell =
          shellName === "zsh" ||
          shellName === "fish" ||
          (shellName === "bash" && platform !== "darwin");

        if (platform === "win32" || !safeDir || !supportedShell) {
          assert.isUndefined(setup);
          assert.isUndefined(cmd);
          return;
        }
        if (shellName === "fish" && !safeCfg) {
          assert.isUndefined(setup);
          return;
        }
        if (shellName === "zsh" && !safeZdot) {
          assert.isUndefined(setup);
          return;
        }
        assert.isDefined(setup);
        assert.isDefined(cmd);
      },
      { runs: 150, seed: 0x2005 },
    );

    forAll(
      arb.record({
        preferred: arb.constantFrom(undefined, 'C:\\Bin;"C:\\Tools"', "C:\\bin"),
        inherited: arb.constantFrom(undefined, "C:\\BIN;C:\\Windows\\System32"),
      }),
      ({ preferred, inherited }) => {
        const merged = mergePathValues(preferred, inherited, "win32");
        if (merged !== undefined) {
          assert.notInclude(merged, '"');
          const lowerParts = merged.split(";").map((p) => p.toLowerCase());
          assert.equal(new Set(lowerParts).size, lowerParts.length);
        }
        const record: NodeJS.ProcessEnv = {
          Path: "C:\\Old",
          path: "C:\\Older",
          PATH: "C:\\Oldest",
        };
        setWindowsPath(record, merged ?? null);
        const pathKeys = Object.keys(record).filter((k) => k.toUpperCase() === "PATH");
        assert.equal(pathKeys.length, merged === undefined ? 0 : 1);
      },
      { runs: 100, seed: 0x2006 },
    );
  });

  it("terminal/notebook ANSI and redraw sanitization strips escapes, collapses CRs, and respects span caps", () => {
    forAll(
      arb.record({
        fragments: safeAnsiTextArb,
        maxSpans: arb.integer(1, 10),
      }),
      ({ fragments, maxSpans }) => {
        const raw = fragments.join("");
        const plain = terminalOutputPlainText(raw);
        assert.notMatch(plain, /\x1b\[[0-9;:]*m/u);
        assert.equal(terminalOutputPlainText(plain), plain);

        const vtStripped = NodeUtil.stripVTControlCharacters(raw);
        assert.notMatch(vtStripped, /\x1b\[[0-9;:]*m/u);

        const collapsed = terminalOutputCollapseRedraws(vtStripped);
        assert.notMatch(collapsed, /\r(?!\n)/u);
        assert.equal(terminalOutputCollapseRedraws(collapsed), collapsed);
        for (const line of collapsed.split("\n")) {
          if (line.length > 0) {
            const firstCode = line.charCodeAt(0);
            assert.isTrue(firstCode < 0xdc00 || firstCode > 0xdfff);
          }
        }

        const spans = terminalOutputSpans(raw, TERMINAL_PALETTES.dark, maxSpans);
        assert.isAtMost(spans.length, maxSpans + 1);
        const joined = spans.map((s) => s.text).join("");
        assert.equal(joined, plain);
      },
      { runs: 200, seed: 0x3001 },
    );
  });

  it("advertisedEndpoint and remote pairing URL helpers strip paths, queries, fragments, and tokens cleanly", () => {
    forAll(
      arb.record({
        scheme: arb.constantFrom("http", "https", "ws", "wss", "ftp", "file"),
        host: arb.constantFrom("relay.example.com", "127.0.0.1:3773", "[::1]:8443"),
        path: arb.constantFrom("", "/", "/nested/path", "/api/guest"),
        secret: arb.string({ minLength: 6, maxLength: 18, alphabet: SAFE_URL_TOKEN_ALPHABET }),
      }),
      ({ scheme, host, path, secret }) => {
        const raw = `${scheme}://${host}${path}?token=${secret}&other=1#token=${secret}`;
        if (scheme === "ftp" || scheme === "file") {
          assert.throws(() => normalizeHttpBaseUrl(raw));
          assert.throws(() => resolveRemotePairingTarget({ pairingUrl: raw }));
          return;
        }

        const normalized = normalizeHttpBaseUrl(raw);
        const parsed = new URL(normalized);
        assert.equal(parsed.pathname, "/");
        assert.equal(parsed.search, "");
        assert.equal(parsed.hash, "");
        assert.equal(normalizeHttpBaseUrl(normalized), normalized);

        const advertised = createAdvertisedEndpoint({
          id: "ep-1",
          label: "Test",
          provider: { id: "direct", label: "Direct", kind: "core", isAddon: false },
          httpBaseUrl: raw,
          reachability: "lan",
          source: "user",
        });
        assert.equal(advertised.httpBaseUrl, normalized);
        assert.equal(advertised.wsBaseUrl, deriveWsBaseUrl(normalized));
        if (parsed.protocol === "http:") {
          assert.equal(advertised.compatibility.hostedHttpsApp, "mixed-content-blocked");
        }

        const withHashToken = setPairingTokenOnUrl(new URL(`${parsed.origin}/pair`), secret);
        assert.equal(getPairingTokenFromUrl(withHashToken), secret);
        const stripped = stripPairingTokenFromUrl(withHashToken);
        assert.isNull(getPairingTokenFromUrl(stripped));
        assert.notInclude(stripped.href, secret);

        const appLink = buildPairingAppLink(withHashToken.toString());
        assert.equal(readPairingAppLink(appLink), withHashToken.toString());
        const target = resolveRemotePairingTarget({ pairingUrl: withHashToken.toString() });
        assert.equal(target.credential, secret);
        assert.equal(target.httpBaseUrl, normalized);
      },
      { runs: 150, seed: 0x4001 },
    );
  });
});
