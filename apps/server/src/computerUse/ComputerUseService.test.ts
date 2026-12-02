import type {
  ComputerUseAccessLevel,
  ComputerUseActionEffect,
  ComputerUseCaller,
  ComputerUseElementSummary,
  ComputerUseErrorCode,
  ComputerUseTargetWindow,
} from "@t3tools/contracts";
import {
  ComputerUseHostRequest,
  ComputerUseHostResponse,
  ComputerUseServerToDesktopMessage,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { assert, it } from "@effect/vitest";

import {
  ComputerUseError,
  ComputerUseHostBridge,
  ComputerUseService,
  layer,
} from "./ComputerUseService.ts";

const caller = { kind: "native-codey", sessionId: "local-session", label: "Codey" } as const;
const target: ComputerUseTargetWindow = {
  pid: 100,
  processStartTimeMs: 1_200,
  bundleId: "example.editor",
  appName: "Editor",
  windowId: 42,
  title: "Document",
};
const button = {
  refId: "host-button",
  role: "AXButton",
  enabled: true,
  actionNames: ["AXPress"],
  editable: false,
} satisfies ComputerUseElementSummary;
const field = {
  refId: "host-input",
  role: "AXTextField",
  enabled: true,
  actionNames: [],
  editable: true,
} satisfies ComputerUseElementSummary;
const textSentinel = "typed-secret-830df7ef";
const imageSentinel = "iVBORw0KGgpGBDNjTTRi";
const labelSentinel = "ax-label-2608ea02";
const actionInput = { snapshotId: "unapproved-snapshot", refId: "unapproved-ref" };

const fakeHost = () => {
  const fake = {
    accessibility: true,
    screenRecording: true,
    windows: [target],
    check: Effect.void,
    elements: [button, field] as ComputerUseElementSummary[],
    clicks: 0,
    types: 0,
    observations: 0,
    listCalls: 0,
    stops: [] as number[],
    click: Effect.succeed<ComputerUseActionEffect>("confirmed") as ReturnType<
      ComputerUseHostBridge["Service"]["clickControl"]
    >,
    type: Effect.succeed<ComputerUseActionEffect>("confirmed") as ReturnType<
      ComputerUseHostBridge["Service"]["enterText"]
    >,
    stop: Effect.void as ReturnType<ComputerUseHostBridge["Service"]["stop"]>,
  };
  const bridge = ComputerUseHostBridge.of({
    checkPermissions: () =>
      Effect.gen(function* () {
        yield* fake.check;
        return {
          accessibility: fake.accessibility,
          screenRecording: fake.screenRecording,
          responsibleBundleId: "example.host",
          responsiblePid: 200,
          checkedAt: "2026-01-01T00:00:00Z",
        };
      }),
    listWindows: () =>
      Effect.sync(() => {
        fake.listCalls++;
        return fake.windows;
      }),
    getWindowState: (input) =>
      Effect.sync(() => {
        fake.observations++;
        return {
          snapshotId: "host-snapshot",
          target: { ...input.target, privateValue: textSentinel },
          elements: fake.elements.map((element) => ({ ...element, value: textSentinel })),
          screenshotBase64: imageSentinel,
          screenshotMimeType: "image/png",
        };
      }),
    clickControl: (input) =>
      Effect.suspend(() => {
        assert.equal(input.snapshotId, "host-snapshot");
        assert.equal(input.refId, button.refId);
        fake.clicks++;
        return fake.click;
      }),
    enterText: (input) =>
      Effect.suspend(() => {
        assert.equal(input.snapshotId, "host-snapshot");
        assert.equal(input.refId, field.refId);
        fake.types++;
        return fake.type;
      }),
    stop: (generation) =>
      Effect.suspend(() => {
        fake.stops.push(generation);
        return fake.stop;
      }),
  });
  return { fake, bridge };
};

const setup = Effect.fnUntraced(function* (platform: NodeJS.Platform = "darwin") {
  const { fake, bridge } = fakeHost();
  const context = yield* Layer.build(
    layer.pipe(Layer.provide(Layer.succeed(ComputerUseHostBridge, bridge))),
  ).pipe(Effect.provideService(HostProcess.Platform, platform));
  const service = Context.get(context, ComputerUseService);
  return { fake, service };
});

const enabledSetup = Effect.fnUntraced(function* () {
  const setupResult = yield* setup("darwin");
  yield* setupResult.service.onHostConnected({ supportsObserve: true, supportsControl: true });
  yield* setupResult.service.setEnabled(true);
  return setupResult;
});

const expectCode = Effect.fnUntraced(function* (
  effect: Effect.Effect<unknown, ComputerUseError>,
  code: ComputerUseErrorCode,
) {
  const result = yield* Effect.result(effect);
  if (Result.isSuccess(result)) throw new Error(`Expected error ${code}`);
  const error = result.failure;
  assert.equal(error.code, code);
  assert.equal(error.message, code);
  return error;
});

const request = Effect.fnUntraced(function* (
  service: ComputerUseService["Service"],
  access: ComputerUseAccessLevel,
  principal: ComputerUseCaller = caller,
) {
  const fiber = yield* Effect.forkChild(
    service.requestAccess(principal, { requestedAccessLevel: access, reason: textSentinel }),
    { startImmediately: true },
  );
  const { pendingRequest } = yield* service.getState();
  assert.isNotNull(pendingRequest);
  return {
    fiber,
    input: {
      requestId: pendingRequest!.requestId,
      target,
      accessLevel: access,
      disclosureAcknowledged: true as const,
    },
  };
});

const approve = Effect.fnUntraced(function* (
  service: ComputerUseService["Service"],
  access: ComputerUseAccessLevel,
  principal: ComputerUseCaller = caller,
) {
  const pending = yield* request(service, access, principal);
  yield* service.approveRequest(pending.input);
  return yield* Fiber.join(pending.fiber);
});

it.effect("refuses controls on a read-only host without dispatching them", () =>
  Effect.gen(function* () {
    const { service, fake } = yield* setup();
    yield* service.onHostConnected({ supportsObserve: true, supportsControl: false });
    yield* service.setEnabled(true);
    const pending = yield* request(service, "control");
    yield* expectCode(service.approveRequest(pending.input), "UNSUPPORTED_BACKGROUND_ACTION");
    yield* service.approveRequest({ ...pending.input, accessLevel: "view" });
    yield* Fiber.join(pending.fiber);
    yield* expectCode(service.clickControl(caller, actionInput), "UNSUPPORTED_BACKGROUND_ACTION");
    yield* expectCode(
      service.enterText(caller, { ...actionInput, text: "ok" }),
      "UNSUPPORTED_BACKGROUND_ACTION",
    );
    assert.deepEqual([fake.clicks, fake.types], [0, 0]);
  }),
);

it.effect("keeps a probe-only host available for permissions but not window access", () =>
  Effect.gen(function* () {
    const { service, fake } = yield* setup();
    yield* service.onHostConnected();
    yield* service.setEnabled(true);
    assert.include(yield* service.refreshPermissions(), {
      hostConnected: true,
      supportsObserve: false,
      supportsControl: false,
    });
    assert.isFalse(yield* service.isAvailableForCaller(caller));
    yield* expectCode(service.listEligibleWindows(), "UNAVAILABLE_HOST");
    yield* expectCode(
      service.requestAccess(caller, { requestedAccessLevel: "view", reason: "test" }),
      "UNAVAILABLE_HOST",
    );
    yield* expectCode(service.getWindowState(caller, {}), "UNAVAILABLE_HOST");
    yield* expectCode(service.mintExternalPairing(), "UNAVAILABLE_HOST");
    assert.isNull((yield* service.getState()).pendingRequest);
    assert.deepEqual([fake.listCalls, fake.observations], [0, 0]);
  }),
);

it.effect("defaults off and does not expose caller operations or touch the host", () =>
  Effect.gen(function* () {
    const { service, fake } = yield* setup("darwin");
    assert.isFalse((yield* service.getState()).enabled);
    assert.isFalse(yield* service.isAvailableForCaller(caller));
    yield* expectCode(
      service.requestAccess(caller, { requestedAccessLevel: "view", reason: "test" }),
      "DISABLED",
    );
    yield* expectCode(service.getWindowState(caller, {}), "DISABLED");
    yield* expectCode(service.clickControl(caller, actionInput), "DISABLED");
    yield* expectCode(service.enterText(caller, { ...actionInput, text: "ok" }), "DISABLED");
    assert.deepEqual([fake.listCalls, fake.clicks, fake.types, fake.observations], [0, 0, 0, 0]);
    const unsupported = yield* setup("linux");
    yield* expectCode(unsupported.service.setEnabled(true), "UNSUPPORTED_PLATFORM");
    assert.isFalse((yield* unsupported.service.getState()).supported);
  }),
);

it.effect.each([
  ["accessibility", "view"],
  ["screenRecording", "control"],
] as const)("requires live %s permission for %s", ([permission, access]) =>
  Effect.gen(function* () {
    const { service, fake } = yield* enabledSetup();
    fake[permission] = false;
    yield* expectCode(
      service.requestAccess(caller, { requestedAccessLevel: access, reason: "" }),
      "PERMISSION_DENIED",
    );
    assert.isNull((yield* service.getState()).pendingRequest);
    fake[permission] = true;
    yield* approve(service, access);
    const seen = yield* service.getWindowState(caller, {});
    fake[permission] = false;
    yield* expectCode(
      access === "view"
        ? service.getWindowState(caller, {})
        : service.clickControl(caller, {
            snapshotId: seen.snapshotId,
            refId: seen.elements[0]!.refId,
          }),
      "PERMISSION_DENIED",
    );
    assert.isNull((yield* service.getState()).activeGrant);
    assert.equal(fake.clicks, 0);
  }),
);

it.effect(
  "filters denylisted windows and refuses if their identity metadata changes before an action",
  () =>
    Effect.gen(function* () {
      const { service, fake } = yield* enabledSetup();
      const denied = [
        { ...target, windowId: 1, bundleId: "COM.APPLE.TERMINAL" },
        { ...target, windowId: 2, bundleId: "com.apple.systempreferences" },
        { ...target, windowId: 3, appName: "1Password Beta" },
        { ...target, windowId: 4, bundleId: "io.github.yaoshining.y3code.dev" },
        { ...target, windowId: 5, bundleId: "io.github.yaoshining.y3code.computer-use-host.beta" },
      ];
      fake.windows.push(...denied);
      const pending = yield* request(service, "control");
      assert.equal(fake.listCalls, 0);
      assert.deepEqual(yield* service.listEligibleWindows(), [target]);
      for (const window of denied) {
        yield* expectCode(
          service.approveRequest({ ...pending.input, target: window }),
          "DENYLISTED_TARGET",
        );
      }
      yield* service.approveRequest(pending.input);
      yield* Fiber.join(pending.fiber);
      const seen = yield* service.getWindowState(caller, {});
      fake.windows = [{ ...target, appName: "Keychain Access" }];
      yield* expectCode(
        service.clickControl(caller, {
          snapshotId: seen.snapshotId,
          refId: seen.elements[0]!.refId,
        }),
        "DENYLISTED_TARGET",
      );
      assert.equal(fake.clicks, 0);
      assert.isNull((yield* service.getState()).activeGrant);
    }),
);

it.effect(
  "does not disclose or resolve secure roles or subroles, even with guessed host refs",
  () =>
    Effect.gen(function* () {
      const { service, fake } = yield* enabledSetup();
      yield* approve(service, "control");
      fake.elements.push(
        { ...field, refId: "secure", role: "AXSecureTextField", label: labelSentinel },
        { ...button, refId: "password", subrole: "AXPasswordField", label: labelSentinel },
      );
      const state = yield* service.getWindowState(caller, {});
      assert.deepEqual(
        state.elements.map((element) => element.role),
        [button.role, field.role],
      );
      assert.notInclude(JSON.stringify(state), labelSentinel);
      yield* expectCode(
        service.enterText(caller, {
          snapshotId: state.snapshotId,
          refId: "secure",
          text: "example",
        }),
        "STALE_ELEMENT",
      );
      yield* expectCode(
        service.clickControl(caller, { snapshotId: state.snapshotId, refId: "password" }),
        "STALE_ELEMENT",
      );
      assert.deepEqual([fake.clicks, fake.types], [0, 0]);
    }),
);

it.effect("reuses only the approved caller's grant, with no implicit upgrade from view", () =>
  Effect.gen(function* () {
    const { service } = yield* enabledSetup();
    const grant = yield* approve(service, "view");
    const repeat = yield* service.requestAccess(caller, {
      requestedAccessLevel: "view",
      reason: "",
    });
    assert.equal(repeat.grantId, grant.grantId);
    assert.isNull((yield* service.getState()).pendingRequest);
    yield* service.getWindowState(caller, {});
    yield* expectCode(service.clickControl(caller, actionInput), "INSUFFICIENT_SCOPE");
    yield* expectCode(
      service.enterText(caller, { ...actionInput, text: "test" }),
      "INSUFFICIENT_SCOPE",
    );
    yield* expectCode(
      service.requestAccess(caller, { requestedAccessLevel: "control", reason: "" }),
      "INSUFFICIENT_SCOPE",
    );
    const other = { ...caller, sessionId: "other" };
    const external = { ...caller, kind: "external-stdio" } as const;
    yield* expectCode(service.getWindowState(other, {}), "UNAPPROVED_SESSION");
    yield* expectCode(service.getWindowState(external, {}), "UNAPPROVED_SESSION");
    yield* expectCode(
      service.requestAccess(external, { requestedAccessLevel: "view", reason: "" }),
      "UNAPPROVED_SESSION",
    );
  }),
);

it.effect.each([
  ["window changed", [{ ...target, windowId: 99 }], true],
  ["PID reused", [{ ...target, processStartTimeMs: 1_201 }], true],
  ["window disappeared", [], false],
] as const)("revokes a grant when %s", ([, windows, mutate]) =>
  Effect.gen(function* () {
    const { service, fake } = yield* enabledSetup();
    const grant = yield* approve(service, "control");
    const seen = yield* service.getWindowState(caller, {});
    fake.windows = [...windows];
    yield* expectCode(
      mutate
        ? service.clickControl(caller, {
            snapshotId: seen.snapshotId,
            refId: seen.elements[0]!.refId,
          })
        : service.getWindowState(caller, {}),
      "STALE_TARGET",
    );
    assert.isNull((yield* service.getState()).activeGrant);
    assert.equal(fake.stops.at(-1), grant.generation);
    assert.equal(fake.clicks, 0);
  }),
);

it.effect("requires a fresh broker snapshot and consumes it on attempted input", () =>
  Effect.gen(function* () {
    const { service, fake } = yield* enabledSetup();
    yield* approve(service, "control");
    const old = yield* service.getWindowState(caller, {});
    const next = yield* service.getWindowState(caller, {});
    const click = { snapshotId: next.snapshotId, refId: next.elements[0]!.refId };
    yield* expectCode(
      service.clickControl(caller, { ...click, snapshotId: old.snapshotId }),
      "STALE_ELEMENT",
    );
    yield* expectCode(
      service.clickControl(caller, { ...click, refId: old.elements[0]!.refId }),
      "STALE_ELEMENT",
    );
    for (const text of ["", "a".repeat(501), "a\0b"]) {
      yield* expectCode(
        service.enterText(caller, {
          snapshotId: next.snapshotId,
          refId: next.elements[1]!.refId,
          text,
        }),
        "INVALID_INPUT",
      );
    }
    fake.click = Effect.succeed("refused");
    assert.equal((yield* service.clickControl(caller, click)).effect, "refused");
    yield* expectCode(service.clickControl(caller, click), "STALE_ELEMENT");
    assert.deepEqual([fake.clicks, fake.types], [1, 0]);
  }),
);

it.effect(
  "rejects competing input, waits for Stop acknowledgement and suppresses superseded readback",
  () =>
    Effect.gen(function* () {
      const { service, fake } = yield* enabledSetup();
      const grant = yield* approve(service, "control");
      const seen = yield* service.getWindowState(caller, {});
      const input = {
        snapshotId: seen.snapshotId,
        refId: seen.elements[1]!.refId,
        text: textSentinel,
      };
      const started = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<ComputerUseActionEffect>();
      fake.type = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(delivered)),
      );
      const action = yield* Effect.forkChild(service.enterText(caller, input));
      yield* Effect.gen(function* () {
        yield* Deferred.await(started);
        yield* expectCode(service.enterText(caller, input), "BUSY_IN_FLIGHT");
        const stopping = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        fake.stop = Deferred.succeed(stopping, undefined).pipe(
          Effect.andThen(Deferred.await(stopped)),
        );
        const stop = yield* Effect.forkChild(service.stop());
        yield* Effect.gen(function* () {
          yield* Deferred.await(stopping);
          assert.isUndefined(stop.pollUnsafe());
          const snapshot = yield* service.getState();
          assert.isTrue(snapshot.stopPending);
          assert.isNull(snapshot.activeGrant);
          assert.equal(fake.stops.at(-1), grant.generation);
          yield* expectCode(service.enterText(caller, input), "REVOKED_OR_STOPPED");
        }).pipe(Effect.ensuring(Deferred.succeed(stopped, undefined)));
        assert.isFalse((yield* Fiber.join(stop)).stopPending);
      }).pipe(Effect.ensuring(Deferred.succeed(delivered, "unconfirmed")));
      yield* expectCode(Fiber.join(action), "REVOKED_OR_STOPPED");
      assert.deepEqual([fake.types, fake.observations], [1, 1]);
    }),
);

it.effect(
  "revocation cancels a pending approval before a failed barrier; only a successful reset reopens it",
  () =>
    Effect.gen(function* () {
      const { service, fake } = yield* enabledSetup();
      const pending = yield* request(service, "control");
      fake.stop = new ComputerUseError({ code: "UNAVAILABLE_HOST" });
      yield* expectCode(service.revoke(), "UNAVAILABLE_HOST");
      yield* expectCode(Fiber.join(pending.fiber), "REVOKED_OR_STOPPED");
      assert.isTrue((yield* service.getState()).stopPending);
      yield* expectCode(service.approveRequest(pending.input), "REVOKED_OR_STOPPED");
      fake.stop = Effect.void;
      yield* service.onHostDisconnected();
      assert.isFalse((yield* service.getState()).hostConnected);
      yield* expectCode(service.getWindowState(caller, {}), "UNAVAILABLE_HOST");
      yield* service.onHostConnected({ supportsObserve: true, supportsControl: true });
      assert.isNull((yield* service.getState()).pendingRequest);
      assert.isTrue(yield* service.isAvailableForCaller(caller));
    }),
);

it.effect("cannot send input after disable wins a race with preflight permissions", () =>
  Effect.gen(function* () {
    const { service, fake } = yield* enabledSetup();
    yield* approve(service, "control");
    const seen = yield* service.getWindowState(caller, {});
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    fake.check = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)));
    const action = yield* Effect.forkChild(
      service.clickControl(caller, { snapshotId: seen.snapshotId, refId: seen.elements[0]!.refId }),
    );
    yield* Deferred.await(entered);
    assert.isFalse((yield* service.setEnabled(false)).enabled);
    yield* Deferred.succeed(release, undefined);
    yield* expectCode(Fiber.join(action), "REVOKED_OR_STOPPED");
    assert.equal(fake.clicks, 0);
  }),
);

it.effect("uses one readback and never retries unconfirmed typing", () =>
  Effect.gen(function* () {
    const { service, fake } = yield* enabledSetup();
    yield* approve(service, "control");
    const seen = yield* service.getWindowState(caller, {});
    const input = {
      snapshotId: seen.snapshotId,
      refId: seen.elements[1]!.refId,
      text: textSentinel,
    };
    fake.type = Effect.succeed("unconfirmed");
    const result = yield* service.enterText(caller, input);
    assert.equal(result.effect, "unconfirmed");
    assert.include(result.message, "Inspect the readback");
    assert.exists(result.readback);
    assert.isUndefined(result.readback?.screenshotBase64);
    assert.notEqual(result.readback?.snapshotId, seen.snapshotId);
    yield* expectCode(service.enterText(caller, input), "STALE_ELEMENT");
    assert.deepEqual([fake.types, fake.observations], [1, 2]);
  }),
);

it.effect(
  "pairs local stdio clients once, expires unused codes and revokes only the disconnected session",
  () =>
    Effect.gen(function* () {
      const { service, fake } = yield* enabledSetup();
      const expired = yield* service.mintExternalPairing();
      yield* TestClock.adjust("2 minutes");
      yield* expectCode(service.redeemExternalPairing(expired.code, "MCP"), "PAIRING_INVALID");
      assert.isNull((yield* service.getState()).externalPairing.activeCodeExpiresAt);
      const fresh = yield* service.mintExternalPairing();
      assert.notInclude(JSON.stringify(yield* service.getState()), fresh.code);
      const external = yield* service.redeemExternalPairing(fresh.code, "MCP");
      yield* expectCode(service.redeemExternalPairing(fresh.code, "MCP"), "PAIRING_INVALID");
      assert.equal(external.kind, "external-stdio");
      assert.isTrue(yield* service.isAvailableForCaller(external));
      const grant = yield* approve(service, "view", external);
      yield* expectCode(
        service.getWindowState({ ...external, kind: "native-codey" }, {}),
        "UNAPPROVED_SESSION",
      );
      assert.equal(
        (yield* service.disconnectExternalSession("other")).activeGrant?.grantId,
        grant.grantId,
      );
      const result = yield* service.disconnectExternalSession(external.sessionId);
      assert.isNull(result.activeGrant);
      assert.deepEqual(result.externalPairing.activeConnections, []);
      assert.equal(fake.stops.at(-1), grant.generation);
      yield* expectCode(service.getWindowState(external, {}), "UNAPPROVED_SESSION");
    }),
);

it.effect(
  "does not leak text, AX values, or screenshot bytes to snapshots, failures or logs",
  () => {
    const logs: unknown[] = [];
    return Effect.gen(function* () {
      const { service, fake } = yield* enabledSetup();
      const updates: unknown[] = [];
      const resetSeen = yield* Deferred.make<void>();
      let stopping = false;
      yield* Effect.forkChild(
        Stream.runForEach(service.stateChanges, (snapshot) =>
          Effect.gen(function* () {
            updates.push(snapshot);
            if (snapshot.stopPending) stopping = true;
            if (stopping && !snapshot.stopPending) yield* Deferred.succeed(resetSeen, undefined);
          }),
        ),
        { startImmediately: true },
      );
      fake.elements = [button, { ...field, label: labelSentinel }];
      yield* approve(service, "control");
      const seen = yield* service.getWindowState(caller, { screenshot: true });
      assert.equal(seen.screenshotBase64, imageSentinel);
      assert.equal(seen.elements[1]?.label, labelSentinel);
      assert.notInclude(JSON.stringify(seen), textSentinel);
      fake.type = Effect.die(new Error(`${textSentinel} ${imageSentinel} ${labelSentinel}`));
      const failure = yield* expectCode(
        service.enterText(caller, {
          snapshotId: seen.snapshotId,
          refId: seen.elements[1]!.refId,
          text: textSentinel,
        }),
        "UNAVAILABLE_HOST",
      );
      yield* Deferred.await(resetSeen);
      const output = JSON.stringify([
        String(failure),
        failure,
        yield* service.getState(),
        updates,
        logs,
      ]);
      for (const secret of [textSentinel, imageSentinel, labelSentinel])
        assert.notInclude(output, secret);
    }).pipe(
      Effect.provide(
        Logger.layer(
          [
            Logger.make((entry) => {
              logs.push(entry.message);
            }),
          ],
          { mergeWithExisting: false },
        ),
      ),
    );
  },
);

const isHostRequest = Schema.is(ComputerUseHostRequest);
const isHostResponse = Schema.is(ComputerUseHostResponse);
const isServerToDesktopMessage = Schema.is(ComputerUseServerToDesktopMessage);

it("validates method-specific private channel frames", () => {
  const hostAction = {
    type: "request",
    id: "one",
    method: "enterText",
    params: { ...actionInput, target, generation: 1, text: "example" },
  };
  assert.isTrue(isHostRequest(hostAction));
  assert.isFalse(
    isHostRequest({
      ...hostAction,
      params: { ...hostAction.params, text: "\0" },
    }),
  );
  assert.isFalse(
    isHostResponse({
      type: "response",
      id: "one",
      method: "enterText",
      outcome: { ok: true, result: null },
    }),
  );
  assert.isTrue(isServerToDesktopMessage(hostAction));
  assert.isFalse(
    isServerToDesktopMessage({
      type: "request",
      id: "one",
      method: "setEnabled",
      params: { enabled: true },
    }),
  );
});
