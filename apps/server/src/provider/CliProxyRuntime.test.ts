import { it as effectIt } from "@effect/vitest";
import * as Logger from "effect/Logger";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import type { AnyProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  applyCliProxy,
  CLI_PROXY_NO_KEY,
  CLI_PROXY_UNCONFIGURED,
  cliProxyContinuationKey,
  resolveCliProxyConfigMap,
  selectCliProxy,
} from "./CliProxyRuntime.ts";
import { resolveCodexLaunchArgs } from "./codexLaunchArgs.ts";

const a = "http://first.example.test";
const b = "https://second.example.test";
const key = "proxy-sentinel-not-in-argv";
const proxy = { address: a, key, identity: "example" };
const entry = (
  driver: "codex" | "claudeAgent",
  config: object = { useCliProxy: true },
): ProviderInstanceConfig => ({
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  config,
});
const env = (config: ProviderInstanceConfig) =>
  Object.fromEntries(
    (config.environment ?? []).map(({ name, value }) => [
      name,
      typeof value === "string" ? value : undefined,
    ]),
  );
const codex = ProviderInstanceId.make("codex");

afterEach(() => vi.unstubAllGlobals());

describe("CLI proxy runtime", () => {
  it("replaces Claude credentials, including differently cased saved entries", () => {
    const config = applyCliProxy(
      {
        ...entry("claudeAgent"),
        environment: [
          { name: "anthropic_api_key", value: "old", sensitive: true },
          { name: "CLAUDE_CODE_USE_BEDROCK", value: "1", sensitive: false },
          { name: "OTHER", value: "kept", sensitive: false },
        ],
      },
      proxy,
      {},
    );
    expect(env(config)).toMatchObject({
      ANTHROPIC_BASE_URL: a,
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_AUTH_TOKEN: key,
      CLAUDE_CODE_OAUTH_TOKEN: "",
      ANTHROPIC_CUSTOM_HEADERS: "",
      CLAUDE_CODE_USE_BEDROCK: "0",
      CLAUDE_CODE_USE_VERTEX: "0",
      CLAUDE_CODE_USE_FOUNDRY: "0",
      OTHER: "kept",
    });
    expect(env(config)).not.toHaveProperty("anthropic_api_key");
  });

  it("applies Codex arguments after the launch override and passes the key only in env", () => {
    const config = applyCliProxy(
      entry("codex", { useCliProxy: true, launchArgs: "--profile ignored" }),
      proxy,
      {
        T3CODE_CODEX_LAUNCH_ARGS: `--profile kept -c 'model_provider="other"'`,
      },
    );
    const launchArgs = (config.config as { launchArgs: string }).launchArgs;
    const args = tokenizeCliArgs(resolveCodexLaunchArgs(launchArgs, env(config)));
    expect(args.slice(0, 6)).toEqual([
      "--profile",
      "kept",
      "-c",
      'model_provider="other"',
      "-c",
      'model_provider="t3_cli_proxy"',
    ]);
    expect(launchArgs).toContain(`${a}/v1`);
    expect(launchArgs).toContain("T3_CLI_PROXY_API_KEY");
    expect(launchArgs).not.toContain(key);
    expect(env(config).T3_CLI_PROXY_API_KEY).toBe(key);
  });

  effectIt.live("leaves managed Codex and switch-off instances untouched even with no key", () =>
    Effect.gen(function* () {
      const managed = entry("codex", { useCliProxy: true, setupMode: "managed" });
      const off = entry("claudeAgent", { useCliProxy: false });
      expect(applyCliProxy(managed, proxy, {})).toBe(managed);
      const configs = { [codex]: managed, claude: off };
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      expect(
        yield* resolveCliProxyConfigMap(configs, { addresses: [a], apiKey: "" }, () => false),
      ).toBe(configs);
      expect(fetch).not.toHaveBeenCalled();
    }),
  );

  effectIt.live("fails closed with no connection, key or answering address", () =>
    Effect.gen(function* () {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(null, { status: 401 })),
      );
      const configs = { [codex]: entry("codex") };
      const resolve = (connection?: { addresses: string[]; apiKey: string }) =>
        resolveCliProxyConfigMap(configs, connection, () => false).pipe(
          Effect.provideService(HostProcess.Environment, {}),
        );
      expect((yield* resolve())[codex]?.cliProxyError).toBe(CLI_PROXY_UNCONFIGURED);
      expect((yield* resolve({ addresses: [a], apiKey: "" }))[codex]?.cliProxyError).toBe(
        CLI_PROXY_NO_KEY,
      );
      const failed = yield* resolve({ addresses: [a, b], apiKey: key });
      expect(failed[codex]?.cliProxyError).toContain(`${a}, ${b}`);
      expect(JSON.stringify(failed)).not.toContain(key);
    }),
  );

  effectIt.live(
    "chooses the first answering address and keeps continuation across failover only",
    () =>
      Effect.gen(function* () {
        let firstStatus = 200;
        const fetch = vi.fn(
          async (url: URL) =>
            new Response(null, { status: url.href.startsWith(a) ? firstStatus : 200 }),
        );
        vi.stubGlobal("fetch", fetch);
        const select = (addresses: string[]) => selectCliProxy({ addresses, apiKey: key });
        const first = yield* select([a, b]);
        expect(first).toMatchObject({ address: a });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch).toHaveBeenCalledWith(
          new URL(`${a}/v1/models`),
          expect.objectContaining({
            redirect: "error",
            headers: expect.objectContaining({ authorization: `Bearer ${key}` }),
          }),
        );
        firstStatus = 503;
        const second = yield* select([a, b]);
        const different = yield* select([b]);
        if (!("address" in first && "address" in second && "address" in different))
          throw new Error("expected a route");
        expect(second.address).toBe(b);
        const continuation = (p: typeof proxy) =>
          cliProxyContinuationKey("home", env(applyCliProxy(entry("codex"), p, {})));
        expect(continuation(first)).toBe(continuation(second));
        expect(continuation(first)).not.toBe(continuation(different));
        expect(continuation(first)).not.toBe(cliProxyContinuationKey("home", {}));
        expect(continuation(first)).not.toContain(a);
        expect(continuation(first)).not.toContain(key);
      }),
  );

  effectIt.live("aborts a stalled probe rather than waiting before the next address", () =>
    Effect.gen(function* () {
      vi.stubGlobal(
        "fetch",
        vi.fn((url: URL, { signal }: { signal: AbortSignal }) =>
          url.href.startsWith(b)
            ? Promise.resolve(new Response(null))
            : new Promise((_resolve, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
              ),
        ),
      );
      expect(yield* selectCliProxy({ addresses: [a, b], apiKey: key })).toMatchObject({
        address: b,
      });
    }),
  );
});

describe("registry CLI proxy wiring", () => {
  effectIt.live("parks unavailable routes without spawning and retries them on refresh", () =>
    Effect.gen(function* () {
      const created: Array<ReturnType<typeof env>> = [];
      const driver: AnyProviderDriver = {
        driverKind: ProviderDriverKind.make("codex"),
        metadata: { displayName: "Codex" },
        configSchema: Schema.Unknown,
        defaultConfig: () => ({}),
        create: (input) =>
          Effect.sync(() => {
            created.push(
              env({ driver: ProviderDriverKind.make("codex"), environment: input.environment }),
            );
            return { instanceId: input.instanceId, enabled: input.enabled } as ProviderInstance;
          }),
      };
      let answering: string | undefined;
      let apiKey = "";
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async (url: URL) =>
            new Response(null, {
              status: answering !== undefined && url.href.startsWith(answering) ? 200 : 503,
            }),
        ),
      );
      const configs = { [codex]: entry("codex") };
      const resolve = Effect.suspend(() =>
        resolveCliProxyConfigMap(configs, { addresses: [a, b], apiKey }, () => false),
      );
      const logs: unknown[] = [];
      yield* Effect.gen(function* () {
        const { registry, mutator } = yield* makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: yield* resolve,
          refreshRuntimeConfigs: resolve.pipe(Effect.asSome),
        });
        const refresh = mutator.refreshRuntimeConfigs;
        const noKey = yield* registry.listUnavailable;
        expect(noKey).toMatchObject([{ status: "error", unavailableReason: CLI_PROXY_NO_KEY }]);
        apiKey = key;
        yield* refresh;
        const unreachable = yield* registry.listUnavailable;
        expect(unreachable).toMatchObject([
          { status: "error", unavailableReason: expect.stringContaining(`${a}, ${b}`) },
        ]);
        expect(created).toEqual([]);
        expect(JSON.stringify([noKey, unreachable, logs])).not.toContain(key);
        answering = a;
        yield* refresh;
        expect(yield* registry.getInstance(codex)).toBeDefined();
        answering = b;
        yield* refresh;
        expect(created).toHaveLength(2);
        expect(created.every((environment) => environment.T3_CLI_PROXY_API_KEY === key)).toBe(true);
        expect(cliProxyContinuationKey("home", created[0]!)).toBe(
          cliProxyContinuationKey("home", created[1]!),
        );
        expect(JSON.stringify(logs)).not.toContain(key);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.merge(
            Layer.mock(SecretResolver.SecretResolver)({}),
            Logger.layer([
              Logger.make(({ message }) => {
                logs.push(message);
              }),
            ]),
          ),
        ),
      );
    }),
  );
});
