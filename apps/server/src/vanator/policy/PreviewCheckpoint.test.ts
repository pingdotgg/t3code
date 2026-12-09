import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, NodeId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as NodeOS from "node:os";

import * as ServerConfig from "../../config.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as PolicyCheckpoint from "./PolicyCheckpoint.ts";
import * as PreviewCheckpoint from "./PreviewCheckpoint.ts";
import { matchSensitiveOrigin, normalizeSensitiveOriginEntry } from "./sensitiveOrigins.ts";
import * as VanatorStore from "./VanatorStore.ts";

const THREAD_ID = ThreadId.make("thread-preview-gate");
const RUN_ID = RunId.make("run-preview-gate");
const NODE_ID = NodeId.make("node-preview-gate");
const PROVIDER_ID = ProviderInstanceId.make("claudeAgent");

const scope: McpInvocationContext.McpThreadInvocationScope = {
  environmentId: EnvironmentId.make("env-preview-gate"),
  requestNamespace: "provider-session-preview-gate",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session-preview-gate",
    providerInstanceId: PROVIDER_ID,
  },
  client: undefined,
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};

interface HarnessOptions {
  readonly url?: string | null;
  readonly title?: string;
  readonly tabs?: ReadonlyArray<{ readonly url: string | null }>;
  readonly statusFails?: boolean;
  readonly userSites?: ReadonlyArray<string>;
  readonly consent?: boolean;
  readonly answer?: boolean;
  readonly runOwner?: ProviderInstanceId | null;
}

const runGate = (input: PreviewCheckpoint.PreviewGateInput, options: HarnessOptions = {}) =>
  Effect.gen(function* () {
    const asked = yield* Ref.make<Array<PolicyCheckpoint.AuthorizeInput>>([]);
    const layer = PreviewCheckpoint.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ServerConfig.ServerConfig, { port: 3773, host: undefined } as never),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({
            invoke: () =>
              options.statusFails
                ? Effect.fail({ _tag: "PreviewAutomationTimeoutError" } as never)
                : Effect.succeed({
                    url: options.url === undefined ? "http://localhost:5173/" : options.url,
                    title: options.title ?? null,
                    ...(options.tabs === undefined ? {} : { tabs: options.tabs }),
                  } as never),
          }),
          Layer.mock(VanatorStore.VanatorStore)({
            getPolicy: Effect.succeed({
              allowlist: [],
              sensitiveApps: [],
              sensitiveOrigins: options.userSites ?? [],
            }),
            hasConsent: () => Effect.succeed(options.consent ?? false),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () =>
              Effect.succeed({
                runs:
                  options.runOwner === null
                    ? []
                    : [
                        {
                          id: RUN_ID,
                          ordinal: 1,
                          status: "running" as const,
                          rootNodeId: NODE_ID,
                          providerInstanceId: options.runOwner ?? PROVIDER_ID,
                        },
                      ],
              } as never),
          }),
          Layer.mock(PolicyCheckpoint.PolicyCheckpoint)({
            authorize: (authorizeInput) =>
              Ref.update(asked, (list) => [...list, authorizeInput]).pipe(
                Effect.as({
                  allowed: options.answer ?? true,
                  reason: options.answer === false ? "Declined by user." : "Approved by user.",
                }),
              ),
          }),
        ),
      ),
    );
    const result = yield* Effect.gen(function* () {
      const checkpoint = yield* PreviewCheckpoint.PreviewCheckpoint;
      return yield* checkpoint.gate(scope, input);
    }).pipe(Effect.provide(layer), Effect.result);
    return { result, asked: yield* Ref.get(asked) };
  });

describe("matchSensitiveOrigin", () => {
  it.each([
    ["https://mail.google.com/mail/u/0/#inbox", [], "mail.google.com"],
    ["https://www.paypal.com/myaccount", [], "paypal.com"],
    ["https://login.microsoftonline.com/common", [], "login.microsoftonline.com"],
    ["https://mail.example.co/", [], "mail.*"],
    ["https://checkout.shop.co/cart", [], "checkout.*"],
    ["https://MAIL.GOOGLE.COM./", [], "mail.google.com"],
    ["https://app.internal.test/", ["internal.test"], "internal.test"],
    ["https://internal.test/", ["https://internal.test/path"], "internal.test"],
    ["https://x.bank.test/", ["*.bank.test"], "bank.test"],
    ["https://outlook.com/", [], "outlook.com"],
    ["blob:https://mail.google.com/0b6f-uuid", [], "mail.google.com"],
    ["https://auth.myapp.localhost/", ["myapp.localhost"], "myapp.localhost"],
  ] as const)("%s is sensitive", (url, user, matched) => {
    expect(matchSensitiveOrigin(url, user)?.matched).toBe(matched);
  });

  it.each([
    ["http://localhost:5173/login", []],
    ["http://127.0.0.1:3000/", []],
    ["http://mail.localhost/", []],
    ["https://github.com/", []],
    ["https://notpaypal.com/", []],
    ["https://mail.com/", []],
    ["about:blank", []],
    ["file:///C:/Users/me/mail.html", []],
    [null, []],
    ["not a url", []],
    ["https://internal.testing/", ["internal.test"]],
    ["http://auth.myapp.localhost:5173/", []],
    ["https://login.app.test/", []],
    ["https://checkout.shop.local/", []],
    ["http://auth.localtest.me/", []],
    ["blob:http://localhost:5173/0b6f-uuid", []],
  ] as const)("%s is not sensitive", (url, user) => {
    expect(matchSensitiveOrigin(url, user)).toBeUndefined();
  });

  it("normalizes user entries to bare hosts", () => {
    expect(normalizeSensitiveOriginEntry("  https://Mail.Example.com/inbox ")).toBe(
      "mail.example.com",
    );
    expect(normalizeSensitiveOriginEntry("*.bank.test")).toBe("bank.test");
    expect(normalizeSensitiveOriginEntry("example.org:8443")).toBe("example.org");
    expect(normalizeSensitiveOriginEntry("   ")).toBeUndefined();
    expect(normalizeSensitiveOriginEntry("ftp://files.test")).toBeUndefined();
  });
});

describe("PreviewCheckpoint.gate", () => {
  it.effect("lets ordinary pages through without a card", () =>
    Effect.gen(function* () {
      for (const tool of [
        "preview_act",
        "preview_evaluate",
        "preview_dialog",
        "preview_snapshot",
        "preview_recording_start",
        "preview_recording_stop",
      ] as const) {
        const { result, asked } = yield* runGate({ tool });
        expect(result._tag).toBe("Success");
        expect(asked).toEqual([]);
      }
    }),
  );

  it.effect("asks before acting on a sensitive site, showing the site and action only", () =>
    Effect.gen(function* () {
      const { result, asked } = yield* runGate(
        { tool: "preview_act", action: "type" },
        { url: "https://mail.google.com/mail/u/0/", consent: true },
      );
      expect(result._tag).toBe("Success");
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({
        threadId: THREAD_ID,
        runId: RUN_ID,
        nodeId: NODE_ID,
        tool: "preview_act",
        args: { site: "mail.google.com", action: "type" },
        target: { processName: "mail.google.com" },
        forceAsk: { floorRule: "sensitive_origin" },
      });
    }),
  );

  it.effect("asks before acting on T3 Code's own web UI, on any origin", () =>
    Effect.gen(function* () {
      for (const page of [
        { url: "http://127.0.0.1:3773/", title: "Project / Thread - T3 Code" },
        { url: "https://app.t3.codes/" },
        { url: "http://localhost:3773/login" },
        { url: "http://[::1]:3773/" },
        { url: "http://localhost.:3773/" },
        { url: `http://${NodeOS.hostname()}:3773/` },
      ]) {
        const { result, asked } = yield* runGate({ tool: "preview_act", action: "click" }, page);
        expect(result._tag).toBe("Success");
        expect(asked).toHaveLength(1);
        expect(asked[0]).toMatchObject({ forceAsk: { floorRule: "sensitive_origin" } });
      }
    }),
  );

  it.effect("fails when the user declines", () =>
    Effect.gen(function* () {
      const { result } = yield* runGate(
        { tool: "preview_evaluate" },
        { url: "https://www.paypal.com/", answer: false },
      );
      expect(result._tag).toBe("Failure");
      if (result._tag !== "Failure") return;
      expect(result.failure.code).toBe("policy_denied");
    }),
  );

  it.effect("asks for captures of sensitive sites only without screenshot consent", () =>
    Effect.gen(function* () {
      const withConsent = yield* runGate(
        { tool: "preview_snapshot" },
        { url: "https://app.internal.test/", userSites: ["internal.test"], consent: true },
      );
      expect(withConsent.asked).toEqual([]);

      const snapshotWithoutConsent = yield* runGate(
        { tool: "preview_snapshot" },
        { url: "https://mail.google.com/" },
      );
      expect(snapshotWithoutConsent.asked[0]?.forceAsk?.floorRule).toBe("sensitive_origin_capture");

      const withoutConsent = yield* runGate(
        { tool: "preview_recording_start" },
        { url: "https://app.internal.test/", userSites: ["internal.test"] },
      );
      expect(withoutConsent.result._tag).toBe("Success");
      expect(withoutConsent.asked[0]?.forceAsk?.floorRule).toBe("sensitive_origin_capture");

      const stopWithoutConsent = yield* runGate(
        { tool: "preview_recording_stop" },
        { url: "https://mail.google.com/" },
      );
      expect(stopWithoutConsent.asked[0]?.forceAsk?.floorRule).toBe("sensitive_origin_capture");
    }),
  );

  it.effect(
    "checks a captured page instead of the tab status, skipping a site already cleared",
    () =>
      Effect.gen(function* () {
        const page = { url: "https://mail.google.com/", title: null };
        const navigated = yield* runGate({ tool: "preview_snapshot", page }, { statusFails: true });
        expect(navigated.result._tag).toBe("Success");
        expect(navigated.asked[0]?.forceAsk?.floorRule).toBe("sensitive_origin_capture");

        const cleared = yield* runGate(
          { tool: "preview_snapshot", page, clearedSite: "mail.google.com" },
          { statusFails: true },
        );
        expect(cleared.result._tag).toBe("Success");
        expect(cleared.asked).toEqual([]);
      }),
  );

  it.effect("checks every thread tab before a recording stop", () =>
    Effect.gen(function* () {
      const tabs = [{ url: "http://localhost:5173/" }, { url: "https://mail.google.com/" }];
      const stop = yield* runGate({ tool: "preview_recording_stop" }, { tabs });
      expect(stop.asked[0]?.forceAsk?.floorRule).toBe("sensitive_origin_capture");

      const act = yield* runGate({ tool: "preview_act", action: "click" }, { tabs });
      expect(act.asked).toEqual([]);
    }),
  );

  it.effect("fails closed when the page address cannot be read", () =>
    Effect.gen(function* () {
      const { result, asked } = yield* runGate({ tool: "preview_act" }, { statusFails: true });
      expect(asked).toEqual([]);
      expect(result._tag === "Failure" && result.failure.code).toBe("origin_unknown");
    }),
  );

  it.effect("refuses on a sensitive site when this provider owns no active run", () =>
    Effect.gen(function* () {
      for (const runOwner of [null, ProviderInstanceId.make("opencode")]) {
        const { result, asked } = yield* runGate(
          { tool: "preview_dialog" },
          { url: "https://accounts.google.com/", runOwner },
        );
        expect(asked).toEqual([]);
        expect(result._tag === "Failure" && result.failure.code).toBe("parent_not_active");
      }
    }),
  );
});
