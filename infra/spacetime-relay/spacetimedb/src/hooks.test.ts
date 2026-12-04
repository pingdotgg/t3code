import { ConnectionId } from "spacetimedb";
import { createModuleTestHarness, TestAuth } from "spacetimedb/server/test-utils";
import { describe, expect, it } from "vite-plus/test";

import {
  HOOK_ENDPOINT_RATE_LIMIT_PER_MINUTE,
  HOOK_MAX_HELD_PER_HOOK,
  heldHeaders,
  heldRoomFor,
  parseHookTarget,
  takeRateSlot,
} from "./hooks.ts";
import * as relayModule from "./index.ts";
import spacetime from "./schema.ts";

const KEY = "0123456789abcdef0123456789abcdef";
const base = "https://spacetime.example/v1/database/t3-relay/route/hooks";

describe("parseHookTarget", () => {
  it("reads the target and keeps the sender's own query", () => {
    expect(parseHookTarget(`${base}?a=1&t3=${KEY}/task%2F1/tok%2Ben&b=x%20y`)).toEqual({
      endpointKey: KEY,
      hookId: "task/1",
      token: "tok+en",
      query: "a=1&b=x%20y",
    });
  });

  it("refuses a missing, malformed or extra-segment target", () => {
    expect(parseHookTarget(base)).toBeNull();
    expect(parseHookTarget(`${base}?t3=${KEY}/task`)).toBeNull();
    expect(parseHookTarget(`${base}?t3=${KEY}/task/token/more`)).toBeNull();
    expect(parseHookTarget(`${base}?t3=ABCDEF/task/token`)).toBeNull();
    expect(parseHookTarget(`${base}?t3=${KEY}/%E0%A4%A/token`)).toBeNull();
  });
});

describe("heldHeaders", () => {
  it("drops hop-by-hop, cookie and proxy headers", () => {
    expect(
      heldHeaders([
        ["Content-Type", "application/json"],
        ["X-Hub-Signature-256", "sha256=abc"],
        ["Connection", "keep-alive, X-Custom-Hop"],
        ["X-Custom-Hop", "1"],
        ["Cookie", "a=b"],
        ["Authorization", "Bearer x"],
        ["CF-Ray", "1"],
        ["X-Forwarded-For", "1.2.3.4"],
        ["traceparent", "00-abc"],
      ]),
    ).toEqual({
      "content-type": "application/json",
      "x-hub-signature-256": "sha256=abc",
      authorization: "Bearer x",
    });
  });
});

describe("heldRoomFor", () => {
  const row = (hook_id: string, bytes = 1) => ({ hook_id, body: new Uint8Array(bytes) });

  it("caps requests held for one hook", () => {
    const held = Array.from({ length: HOOK_MAX_HELD_PER_HOOK }, () => row("a"));
    expect(heldRoomFor(held, "a", 1)).toBe(false);
    expect(heldRoomFor(held, "b", 1)).toBe(true);
  });

  it("caps the bytes held for the environment", () => {
    expect(heldRoomFor([row("a", 50 * 1_048_576)], "b", 1)).toBe(false);
  });
});

describe("takeRateSlot", () => {
  it("fills a window, then starts a new one a minute later", () => {
    const full = { started: 0n, count: HOOK_ENDPOINT_RATE_LIMIT_PER_MINUTE };
    expect(takeRateSlot({ started: 0n, count: 0 }, 1n)).toEqual({ started: 0n, count: 1 });
    expect(takeRateSlot(full, 59_999_999n)).toBeNull();
    expect(takeRateSlot(full, 60_000_000n)).toEqual({ started: 60_000_000n, count: 1 });
  });
});

describe("unlinking", () => {
  it("stops holding webhooks once the environment's last link goes", () => {
    const test = createModuleTestHarness(spacetime, relayModule);
    const env = TestAuth.fromJwtPayload(
      JSON.stringify({ iss: "https://env.test", sub: "laptop" }),
      new ConnectionId(1n),
    );
    const identity = test.withReducerTx(env, (ctx) => {
      relayModule.register_environment(ctx, { environment_id: "env-1", label: "Laptop" });
      relayModule.set_hook_endpoint(ctx, { key: KEY, hold: true });
      return ctx.sender;
    });
    test.withReducerTx(TestAuth.internal(), (ctx) => {
      ctx.db.environment_link.insert({
        id: 0n,
        owner: ctx.identity,
        environment: identity,
        created_at: ctx.timestamp,
        session: "",
        remote: false,
      });
    });

    test.withReducerTx(env, (ctx) => relayModule.forget_links(ctx, {}));

    expect(test.db.hook_endpoint.environment.find(identity)?.hold).toBe(false);
  });
});

describe("set_hook_endpoint", () => {
  it("drops the requests it held once holding is turned off", () => {
    const test = createModuleTestHarness(spacetime, relayModule);
    const env = TestAuth.fromJwtPayload(
      JSON.stringify({ iss: "https://env.test", sub: "laptop" }),
      new ConnectionId(1n),
    );
    const identity = test.withReducerTx(env, (ctx) => {
      relayModule.register_environment(ctx, { environment_id: "env-1", label: "Laptop" });
      relayModule.set_hook_endpoint(ctx, { key: KEY, hold: true });
      ctx.db.held_hook.insert({
        id: 0n,
        environment: ctx.sender,
        hook_id: "scheduled-task:hook",
        token: "tok",
        method: "POST",
        query: "",
        headers: "{}",
        body: new Uint8Array(),
        received_at: ctx.timestamp,
      });
      return ctx.sender;
    });

    test.withReducerTx(env, (ctx) => relayModule.set_hook_endpoint(ctx, { key: KEY, hold: true }));
    expect(test.db.held_hook.environment.filter(identity).next().done).toBe(false);

    test.withReducerTx(env, (ctx) => relayModule.set_hook_endpoint(ctx, { key: KEY, hold: false }));
    expect(test.db.held_hook.environment.filter(identity).next().done).toBe(true);
  });
});
