import type {
  ComputerUseHostGetWindowStateInput,
  ComputerUseTargetWindow,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import { HostSession } from "../../../desktop/computer-use-host/session.ts";
import { ComputerUseError, ComputerUseService } from "./ComputerUseService.ts";
import { isDenylisted, redactElement } from "./policy.ts";
import { layerFakeHost, permissions, target } from "./transport.testkit.ts";

const button = {
  refId: "button",
  role: "AXButton",
  actionNames: ["AXPress"],
  enabled: true,
  editable: false,
};
const makeHost = (windows = [target], elements = [button]) =>
  new HostSession(() => ({
    checkPermissions: async () => permissions,
    listWindows: async () => windows,
    verifyWindow: async () => true,
    observe: async () => ({
      elements: elements.map((element) => ({ ...element, token: "local" })),
    }),
    prepareAction: async () => undefined,
    stop: async () => {},
  }));

const read = (host: HostSession, params: ComputerUseHostGetWindowStateInput) =>
  host.respond({ type: "request", id: "read", method: "getWindowState", params });

it.effect(
  "uses a generation above the real HostSession stop fence after connect and reconnect",
  () => {
    const host = makeHost();
    const bridge = layerFakeHost({
      checkPermissions: () =>
        Effect.gen(function* () {
          const reply = yield* Effect.promise(() =>
            host.respond({
              type: "request",
              id: "permissions",
              method: "checkPermissions",
              params: null,
            }),
          );
          if (reply.method !== "checkPermissions") throw new Error("Unexpected host reply");
          if (!reply.outcome.ok) return yield* new ComputerUseError({ code: reply.outcome.code });
          return reply.outcome.result;
        }),
      listWindows: () =>
        Effect.gen(function* () {
          const reply = yield* Effect.promise(() =>
            host.respond({
              type: "request",
              id: "list",
              method: "listWindows",
              params: null,
            }),
          );
          if (reply.method !== "listWindows") throw new Error("Unexpected host reply");
          if (!reply.outcome.ok) return yield* new ComputerUseError({ code: reply.outcome.code });
          return reply.outcome.result;
        }),
      getWindowState: (params) =>
        Effect.gen(function* () {
          const reply = yield* Effect.promise(() => read(host, params));
          if (reply.method !== "getWindowState") throw new Error("Unexpected host reply");
          if (!reply.outcome.ok) return yield* new ComputerUseError({ code: reply.outcome.code });
          return reply.outcome.result;
        }),
      stop: (generation) =>
        Effect.gen(function* () {
          const reply = yield* Effect.promise(() =>
            host.respond({
              type: "request",
              id: "stop",
              method: "stopAndResetWorker",
              params: { generation },
            }),
          );
          if (!reply.outcome.ok) return yield* new ComputerUseError({ code: reply.outcome.code });
        }),
    });
    return Effect.gen(function* () {
      const service = yield* ComputerUseService;
      const caller = { kind: "native-codey", sessionId: "local", label: "Codey" } as const;
      const approveAndObserve = Effect.gen(function* () {
        const approval = yield* service.stateChanges.pipe(
          Stream.filter((state) => state.pendingRequest !== null),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );
        const pending = yield* service
          .requestAccess(caller, {
            requestedAccessLevel: "view",
            reason: "Inspect fixture",
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        const [state] = yield* Fiber.join(approval);
        yield* service.approveRequest({
          requestId: state!.pendingRequest!.requestId,
          target,
          accessLevel: "view",
          disclosureAcknowledged: true,
        });
        const grant = yield* Fiber.join(pending);
        const observed = yield* service.getWindowState(caller, {});
        expect(observed.target).toEqual(target);
        expect(observed.elements).toMatchObject([{ role: "AXButton" }]);
        return grant.generation;
      });
      const capabilities = { supportsObserve: host.supportsObserve, supportsControl: false };
      expect(yield* service.onHostConnected(capabilities)).toMatchObject({
        supportsObserve: true,
        supportsControl: false,
      });
      yield* service.setEnabled(true);
      const first = yield* approveAndObserve;
      yield* service.stop();
      const stale = yield* Effect.promise(() =>
        read(host, { target, screenshot: false, generation: first }),
      );
      expect(stale.outcome).toEqual({ ok: false, code: "REVOKED_OR_STOPPED" });
      const next = yield* approveAndObserve;
      expect(next).toBe(first + 1);
      yield* service.onHostDisconnected();
      yield* service.onHostConnected(capabilities);
      expect(yield* approveAndObserve).toBeGreaterThan(next);
    }).pipe(Effect.provide(bridge));
  },
);

it("applies the same target and secure-element policy in the server and host", async () => {
  const identities = [
    ["com.apple.Terminal", "Terminal"],
    ["org.kde.konsole", "Konsole"],
    ["me.proton.pass", "Proton Pass"],
    ["com.agilebits.onepassword7", "1Password"],
    ["com.apple.systempreferences", "System Settings"],
    ["io.github.yaoshining.y3code", "Y3 Code"],
    ["io.github.yaoshining.y3code.computer-use-host", "Y3 Computer Use Host"],
  ] as const;
  const windows = [
    target,
    ...identities.flatMap(([bundleId, appName], index) => [
      { ...target, bundleId, windowId: 2 * index + 1 },
      { ...target, appName, windowId: 2 * index + 2 },
    ]),
  ];
  const elements = [
    button,
    { ...button, refId: "role", role: "AXSecureTextField" },
    { ...button, refId: "subrole", subrole: "AXPasswordField" },
    { ...button, refId: "label", label: "Verification code" },
  ];
  const host = makeHost(windows, elements);
  expect(windows.filter((window) => !isDenylisted(window))).toEqual([target]);
  const listed = await host.respond({
    type: "request",
    id: "list",
    method: "listWindows",
    params: null,
  });
  expect(listed.outcome).toEqual({ ok: true, result: [target] });
  const observe = (window: ComputerUseTargetWindow) =>
    read(host, { target: window, generation: 1, screenshot: false });
  for (const window of windows.slice(1)) {
    expect((await observe(window)).outcome).toEqual({ ok: false, code: "DENYLISTED_TARGET" });
  }
  const serverElements = elements.flatMap((element) => redactElement(element, element.refId) ?? []);
  expect(serverElements).toEqual([button]);
  const observed = await observe(target);
  expect(observed.outcome).toMatchObject({ ok: true, result: { elements: serverElements } });
});
