import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ServerSettingsService } from "../serverSettings.ts";
import * as AgentControl from "../agentControl/AgentControl.ts";
import * as ComputerUse from "./ComputerUse.ts";
import { ComputerUseHelper } from "./ComputerUseHelper.ts";

const textEdit = {
  name: "TextEdit",
  bundleId: "com.apple.TextEdit",
  pid: 42,
  path: "/System/Applications/TextEdit.app",
  active: false,
  hidden: false,
};

const setup = Effect.gen(function* () {
  const agentControl = yield* AgentControl.AgentControl;
  const settings = yield* Ref.make<ServerSettings>(DEFAULT_SERVER_SETTINGS);
  const stops = yield* Ref.make(0);
  const asked = yield* Ref.make<ReadonlyArray<{ message: string; always: string | undefined }>>([]);
  const computerUse = yield* ComputerUse.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(
          ComputerUseHelper,
          ComputerUseHelper.of({
            supported: true,
            request: () => Effect.die("no helper request expected"),
            stop: Ref.update(stops, (count) => count + 1),
          }),
        ),
        Layer.mock(ServerSettingsService)({
          getSettings: Ref.get(settings),
          updateSettings: (patch) =>
            Ref.updateAndGet(settings, (current) => ({ ...current, ...patch }) as ServerSettings),
        }),
      ),
    ),
  );
  const authorize = (
    answer: ComputerUse.ComputerUseApproval,
    app: ComputerUse.ComputerResolvedApp = textEdit,
    session = "thread-a",
  ) =>
    computerUse.authorize({
      operation: "act",
      session,
      app,
      agent: "Claude",
      ask: ({ message, always }) =>
        Ref.update(asked, (all) => [...all, { message, always }]).pipe(Effect.as(answer)),
    });
  return { computerUse, agentControl, settings, stops, asked, authorize };
}).pipe(Effect.provide(AgentControl.layer));

it.effect("asks once per session and app, then lets the session through", () =>
  Effect.gen(function* () {
    const { authorize, asked } = yield* setup;
    expect(yield* authorize("accepted")).toBe("granted");
    expect(yield* authorize("declined")).toBe("granted");
    expect(yield* Ref.get(asked)).toEqual([
      { message: "Allow Claude to control TextEdit?", always: "Always allow TextEdit" },
    ]);
    // Another agent session has to ask for itself.
    expect((yield* authorize("declined", textEdit, "thread-b").pipe(Effect.flip)).reason).toBe(
      "declined",
    );
  }),
);

it.effect("an always answer lands in Settings and covers every session", () =>
  Effect.gen(function* () {
    const { authorize, settings, asked } = yield* setup;
    expect(yield* authorize("acceptedAlways")).toBe("granted");
    expect((yield* Ref.get(settings)).computerUseAllowedApps).toEqual([
      { bundleId: "com.apple.TextEdit", name: "TextEdit" },
    ]);
    expect(yield* authorize("declined", textEdit, "thread-b")).toBe("granted");
    expect((yield* Ref.get(asked)).length).toBe(1);
  }),
);

it.effect("denied apps and blocked terminals fail without asking", () =>
  Effect.gen(function* () {
    const { authorize, asked } = yield* setup;
    const keychain = { ...textEdit, name: "Keychain Access", bundleId: "com.apple.keychainaccess" };
    expect((yield* authorize("accepted", keychain).pipe(Effect.flip)).reason).toBe("app_denied");
    const terminal = { ...textEdit, name: "Terminal", bundleId: "com.apple.Terminal" };
    const blocked = yield* authorize("accepted", terminal).pipe(Effect.flip);
    expect(blocked.reason).toBe("terminal_not_allowed");
    expect(blocked.message).toContain("Settings → Computer use");
    expect(yield* Ref.get(asked)).toEqual([]);
  }),
);

it.effect("an agent that cannot ask is told to have the user allow the app", () =>
  Effect.gen(function* () {
    const { authorize } = yield* setup;
    const failure = yield* authorize("unavailable").pipe(Effect.flip);
    expect(failure.reason).toBe("approval_unavailable");
    expect(failure.message).toContain("Always allowed apps");
    expect((yield* authorize("unconfirmed").pipe(Effect.flip)).reason).toBe("approval_unconfirmed");
    expect(yield* authorize("asked")).toBe("asked");
  }),
);

it.effect("stop ends the helper, what agents are doing, and every session's approval", () =>
  Effect.gen(function* () {
    const { computerUse, agentControl, authorize, stops, asked } = yield* setup;
    const activity = () => agentControl.activity.pipe(Stream.take(1), Stream.runHead);
    yield* authorize("accepted");
    expect(yield* activity()).toEqual(Option.some({ controlling: [], approved: ["TextEdit"] }));

    const inChrome = yield* agentControl
      .track({ kind: "chrome", name: "Work" }, Effect.never, "stopped" as const)
      .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
    expect(yield* activity()).toEqual(
      Option.some({ controlling: [{ kind: "chrome", name: "Work" }], approved: ["TextEdit"] }),
    );

    yield* computerUse.stop;
    expect(yield* Fiber.join(inChrome)).toBe("stopped");
    expect(yield* Ref.get(stops)).toBe(1);
    expect(yield* activity()).toEqual(Option.some({ controlling: [], approved: [] }));
    expect((yield* authorize("declined").pipe(Effect.flip)).reason).toBe("declined");
    expect((yield* Ref.get(asked)).length).toBe(2);
  }),
);

it.effect("for a moment after a stop, new actions are refused too", () =>
  Effect.gen(function* () {
    const { computerUse, agentControl } = yield* setup;
    const act = agentControl.track(
      { kind: "chrome", name: "Work" },
      Effect.succeed("done" as const),
      "stopped" as const,
    );
    expect(yield* act).toBe("done");
    yield* computerUse.stop;
    expect(yield* act.pipe(Effect.flip)).toBe("stopped");
    yield* TestClock.adjust("3 seconds");
    expect(yield* act).toBe("done");
  }),
);
