import { describe, expect, it } from "@effect/vitest";
import { MAX_DESKTOP_POLICY_LIST_ENTRIES, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopRuntime from "../desktop/DesktopRuntime.ts";
import * as DesktopPolicyService from "./DesktopPolicyService.ts";
import * as VanatorStore from "./VanatorStore.ts";

const THREAD_A = ThreadId.make("thread-policy-a");
const THREAD_B = ThreadId.make("thread-policy-b");

const makeLayer = () => {
  const sqlLayer = Layer.mergeAll(
    NodeSqliteClient.layer({ filename: ":memory:" }),
    Digest.layerWebCrypto,
  );
  const storeLayer = Layer.effect(VanatorStore.VanatorStore, VanatorStore.make).pipe(
    Layer.provide(sqlLayer),
  );
  const runtimeLayer = Layer.mock(DesktopRuntime.DesktopRuntime)({
    status: Effect.succeed({ state: "running" as const, pid: 1234 }),
  });
  return DesktopPolicyService.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(storeLayer, runtimeLayer)),
  );
};

describe("DesktopPolicyService", () => {
  it.effect("returns defaults, updates thread level, global lists, and screenshot consent", () =>
    Effect.gen(function* () {
      const policy = yield* DesktopPolicyService.DesktopPolicyService;

      const initial = yield* policy.get({ threadId: THREAD_A });
      expect(initial).toEqual({
        level: "read",
        allowlist: [],
        sensitiveApps: [],
        sensitiveOrigins: [],
        screenshotConsent: false,
        runtime: { state: "running", pid: 1234 },
      });

      yield* policy.setLevel({ threadId: THREAD_A, level: "write" });
      yield* policy.setLists({
        allowlist: ["  notepad  ", "", "   ", "calc.exe"],
        sensitiveApps: [" 1password ", ""],
        sensitiveOrigins: [
          "https://Mail.Example.com/inbox",
          "*.bank.test",
          "",
          "   ",
          "mail.example.com",
        ],
      });
      yield* policy.setConsent({ threadId: THREAD_A, scope: "screenshots", granted: true });

      const updatedA = yield* policy.get({ threadId: THREAD_A });
      expect(updatedA).toEqual({
        level: "write",
        allowlist: ["notepad", "calc.exe"],
        sensitiveApps: ["1password"],
        sensitiveOrigins: ["mail.example.com", "bank.test"],
        screenshotConsent: true,
        runtime: { state: "running", pid: 1234 },
      });

      // Thread B keeps its own level and consent while seeing global lists.
      const updatedB = yield* policy.get({ threadId: THREAD_B });
      expect(updatedB.level).toBe("read");
      expect(updatedB.screenshotConsent).toBe(false);
      expect(updatedB.allowlist).toEqual(["notepad", "calc.exe"]);
      expect(updatedB.sensitiveApps).toEqual(["1password"]);
      expect(updatedB.sensitiveOrigins).toEqual(["mail.example.com", "bank.test"]);

      // Omitting threadId (used by Settings) returns global lists + safe defaults.
      const globalOnly = yield* policy.get({});
      expect(globalOnly.level).toBe("read");
      expect(globalOnly.screenshotConsent).toBe(false);
      expect(globalOnly.allowlist).toEqual(["notepad", "calc.exe"]);
      expect(globalOnly.sensitiveOrigins).toEqual(["mail.example.com", "bank.test"]);

      yield* policy.setConsent({ threadId: THREAD_A, scope: "screenshots", granted: false });
      expect((yield* policy.get({ threadId: THREAD_A })).screenshotConsent).toBe(false);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("rejects lists exceeding 100 non-empty entries", () =>
    Effect.gen(function* () {
      const policy = yield* DesktopPolicyService.DesktopPolicyService;
      const exactly100 = Array.from(
        { length: MAX_DESKTOP_POLICY_LIST_ENTRIES },
        (_, i) => `app${i}`,
      );
      yield* policy.setLists({ allowlist: [...exactly100, "", "   "] });
      expect((yield* policy.get({})).allowlist).toHaveLength(MAX_DESKTOP_POLICY_LIST_ENTRIES);

      const tooMany = Array.from(
        { length: MAX_DESKTOP_POLICY_LIST_ENTRIES + 1 },
        (_, i) => `app${i}`,
      );
      const err = yield* policy.setLists({ sensitiveApps: tooMany }).pipe(Effect.flip);
      expect(err.reason).toBe("too_many_entries");

      const tooManyOrigins = Array.from(
        { length: MAX_DESKTOP_POLICY_LIST_ENTRIES + 1 },
        (_, i) => `site${i}.example.com`,
      );
      const originErr = yield* policy
        .setLists({ sensitiveOrigins: tooManyOrigins })
        .pipe(Effect.flip);
      expect(originErr.reason).toBe("too_many_entries");
    }).pipe(Effect.provide(makeLayer())),
  );
});
