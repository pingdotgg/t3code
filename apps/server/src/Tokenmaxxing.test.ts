import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthDiagnosticsReadScope,
  AuthEnvironmentMaintainScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { TokenmaxxingInput, type TokenmaxxingDay } from "@t3tools/contracts/tokenmaxxing";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as RpcTest from "effect/rpc/RpcTest";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as ServerConfig from "./config.ts";
import * as Tokenmaxxing from "./Tokenmaxxing.ts";

const day: TokenmaxxingDay = {
  date: "2026-06-20",
  model: "gpt-5.4",
  source: "codex",
  inputTokens: 15,
  outputTokens: 5,
  cacheReadTokens: 80,
  cacheCreationTokens: 0,
  totalTokens: 100,
  costUsd: 0.001,
};
const sync = { action: "sync", expectedLogin: "alice", days: [day] } as const;
const config = { deviceId: "d047a448-50aa-4d94-9c20-2faec3138af1", token: "tmx_" + "a".repeat(43) };
const me = () => Response.json({ user: { login: "alice", id: "alice-id", name: "Private" } });
const linked = { status: "linked", login: "alice" };
const unlinked = { status: "unlinked", login: null };
const layer = Tokenmaxxing.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(".", { prefix: "ak-reporter-" })),
  Layer.provideMerge(NodeServices.layer),
);

const makeReporter = Effect.fn("test.makeReporter")(function* () {
  yield* TestClock.setTime(Date.parse("2026-06-20T12:00:00Z"));
  const { baseDir, stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const service = yield* Tokenmaxxing.Tokenmaxxing;
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error("private failure"));
  const cli = path.join(baseDir, "config.json");
  const link = path.join(stateDir, "tokenmaxxing-link.json");
  const run = (input: TokenmaxxingInput) =>
    service
      .run(input)
      .pipe(
        Effect.provideService(HostProcess.Environment, { TOKENMAXXING_CONFIG_DIR: baseDir }),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
  return { run, fs, fetch, cli, link };
});

it.effect(
  "keeps only the reporter binding private and sends a bounded aggregate to the official endpoint",
  () =>
    Effect.gen(function* () {
      const { run, fs, fetch, cli, link } = yield* makeReporter();
      expect(yield* run({ action: "status" })).toEqual(unlinked);
      expect(yield* run(sync)).toEqual(unlinked);
      expect(yield* run({ action: "link" })).toEqual({ status: "missing", login: null });
      yield* fs.writeFileString(cli, JSON.stringify(config), { mode: 0o600 });
      expect(fetch).not.toHaveBeenCalled();
      fetch.mockResolvedValueOnce(me());
      expect(yield* run({ action: "link" })).toEqual(linked);
      expect(JSON.parse(yield* fs.readFileString(link))).toEqual({
        id: "alice-id",
        login: "alice",
        deviceId: config.deviceId,
      });
      if (!(yield* HostProcess.isWindows)) expect((yield* fs.stat(link)).mode & 0o777).toBe(0o600);
      fetch
        .mockResolvedValueOnce(me())
        .mockResolvedValueOnce(Response.json({ received: 1, upserted: 1 }));
      expect(yield* run(sync)).toEqual({ status: "synced", login: "alice", rows: 1 });
      expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
        "https://api.tokenmaxxing.sh/me",
        "https://api.tokenmaxxing.sh/me",
        "https://api.tokenmaxxing.sh/usage/sync",
      ]);
      for (const [, init] of fetch.mock.calls) {
        expect(init?.redirect).toBe("error");
        expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${config.token}`);
      }
      const upload = fetch.mock.calls[2]?.[1];
      expect(upload?.method).toBe("POST");
      expect(JSON.parse(new TextDecoder().decode(upload?.body as Uint8Array))).toEqual({
        days: [day],
        device: { name: "AK Code", platform: yield* HostProcess.Platform },
      });
      fetch
        .mockResolvedValueOnce(me())
        .mockResolvedValueOnce(Response.json({ received: 1, upserted: 0 }));
      expect(yield* run(sync)).toEqual({ status: "partial", login: "alice", rows: 0 });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "blocks stale credentials, account or device changes and unlinks offline without touching CLI state",
  () =>
    Effect.gen(function* () {
      const { run, fs, fetch, cli, link } = yield* makeReporter();
      yield* fs.writeFileString(cli, JSON.stringify(config), { mode: 0o600 });
      fetch.mockResolvedValueOnce(me());
      expect(yield* run({ action: "link" })).toEqual(linked);
      const changed = { status: "changed", login: "alice" };
      expect(yield* run({ ...sync, expectedLogin: "other" })).toEqual(changed);
      expect(yield* run({ action: "unlink", expectedLogin: "other" })).toEqual(changed);
      expect(fetch).toHaveBeenCalledTimes(1);
      for (const user of [
        { login: "alice", id: "other-id" },
        { login: "other", id: "alice-id" },
      ]) {
        fetch.mockResolvedValueOnce(Response.json({ user }));
        expect(yield* run(sync)).toEqual(changed);
      }
      fetch.mockResolvedValueOnce(new Response("private failure", { status: 401 }));
      expect(yield* run(sync)).toEqual({ status: "signedOut", login: "alice" });
      expect(yield* run(sync)).toEqual({ status: "failed", login: "alice" });
      const replacement = JSON.stringify({
        ...config,
        deviceId: "fdf499e8-53db-44ac-84be-95b0d71a5c00",
      });
      yield* fs.writeFileString(cli, replacement);
      expect(yield* run({ action: "link" })).toEqual(changed);
      expect(yield* run(sync)).toEqual(changed);
      expect(yield* run({ action: "unlink", expectedLogin: "alice" })).toEqual(unlinked);
      expect(yield* fs.exists(link)).toBe(false);
      expect(yield* fs.readFileString(cli)).toBe(replacement);
      expect(fetch).toHaveBeenCalledTimes(5);
      expect(fetch.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "refuses malformed, private or duplicate usage and never sends auth to a custom server",
  () =>
    Effect.gen(function* () {
      const { run, fs, fetch, cli } = yield* makeReporter();
      yield* fs.writeFileString(
        cli,
        JSON.stringify({ ...config, apiUrl: "https://other.invalid" }),
        { mode: 0o600 },
      );
      expect(yield* run({ action: "link" })).toEqual({ status: "failed", login: null });
      const valid = Schema.is(TokenmaxxingInput);
      expect(valid({ action: "unlink" })).toBe(false);
      expect(valid({ action: "sync", days: [day] })).toBe(false);
      for (const invalid of [
        { date: "2026-02-30" },
        { source: "custom" },
        { costUsd: Infinity },
        { costUsd: -1 },
        { totalTokens: 101 },
        { inputTokens: 0.5 },
        { cacheReadTokens: -1 },
        { model: "model\nname" },
        { model: "../private" },
        { model: "C:\\local" },
        { model: "https://other.invalid" },
        { model: "<script>" },
      ]) {
        expect(valid({ ...sync, days: [{ ...day, ...invalid }] })).toBe(false);
      }
      for (const days of [
        [],
        [day, day],
        Array.from({ length: 1001 }, (_, i) => ({ ...day, model: "m" + i })),
      ]) {
        expect(valid({ ...sync, days })).toBe(false);
      }
      const privateDay = { ...day, sourcePath: "/private" };
      expect(yield* run({ ...sync, days: [privateDay] })).toEqual({
        status: "failed",
        login: null,
      });
      expect(fetch).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer)),
);

it.effect("only host maintainers can access the Tokenmaxxing reporter", () =>
  Effect.gen(function* () {
    const method = WS_METHODS.serverTokenmaxxing;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, typeof method> =>
          tag !== method,
      ),
    );
    const handlers = group.toLayerHandler(method, () =>
      Effect.succeed({ status: "unlinked" as const, login: null }),
    );
    const reader = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthDiagnosticsReadScope, AuthSettingsWriteScope]),
        ),
      ),
    );
    const inputs: TokenmaxxingInput[] = [
      { action: "status" },
      { action: "link" },
      { action: "unlink", expectedLogin: "alice" },
      sync,
    ];
    for (const input of inputs) {
      expect(yield* reader[method](input).pipe(Effect.flip)).toMatchObject({
        requiredPermission: AuthEnvironmentMaintainScope,
      });
    }
    const maintainer = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthEnvironmentMaintainScope]))),
    );
    expect(yield* maintainer[method]({ action: "status" })).toEqual({
      status: "unlinked",
      login: null,
    });
  }).pipe(Effect.scoped),
);
