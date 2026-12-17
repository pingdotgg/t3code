import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ServerConfig,
  type ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as Duration from "effect/Duration";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { createSettingsQueue } from "./settingsQueue.ts";
import { runAtomCommand, type AtomCommandResult } from "./runtime.ts";

const ID = EnvironmentId.make("offline-settings");
const OTHER = EnvironmentId.make("other-settings");
const isSettingsPatch = Schema.is(ServerSettingsPatch);

function harness(stored = new Map<EnvironmentId, string>()) {
  type Reply = AtomCommandResult<ServerSettings, Error>;
  type Request = {
    environmentId: EnvironmentId;
    patch: ServerSettingsPatch;
    reply: (result: Reply) => void;
  };
  const requests: PromiseWithResolvers<Request>[] = [];
  let sent = 0;
  let received = 0;
  const slot = (index: number) => (requests[index] ??= Promise.withResolvers<Request>());
  const drained = Promise.withResolvers<void>();
  const readyAtom = Atom.family((_id: EnvironmentId) => Atom.make(false));
  const source = Atom.family((_id: EnvironmentId | null) =>
    Atom.make<ServerConfig | null>({ settings: DEFAULT_SERVER_SETTINGS } as ServerConfig),
  );
  const failures: unknown[] = [];
  const queue = createSettingsQueue({
    configValueAtom: source,
    readyAtom,
    storage: {
      read: (id) => stored.get(id) ?? null,
      write: (id, value) => {
        stored.set(id, value);
        if (value === "[]") drained.resolve();
      },
    },
    onFailure: (error) => failures.push(error),
    command: {
      label: "settings-test",
      run: (_registry, { environmentId, input }) => Effect.promise(async () => {
        if (!isSettingsPatch(input.patch)) throw new Error("Invalid settings patch");
        const reply = Promise.withResolvers<Reply>();
        slot(sent++).resolve({ environmentId, patch: input.patch, reply: reply.resolve });
        return reply.promise;
      }).pipe(Effect.flatMap((result) => result._tag === "Success" ? Effect.succeed(result.value) : Effect.failCause(result.cause))),
    },
  });
  const registry = AtomRegistry.make();
  registry.mount(queue.configValueAtom(ID));
  return {
    registry,
    queue,
    source,
    stored,
    failures,
    drained: drained.promise,
    [Symbol.dispose]: () => registry.dispose(),
    next: () => slot(received++).promise,
    connect: (id = ID) => {
      registry.mount(queue.configValueAtom(id));
      registry.set(readyAtom(id), true);
    },
    disconnect: () => registry.set(readyAtom(ID), false),
    settings: () => registry.get(queue.configValueAtom(ID))!.settings,
    save: (patch: ServerSettingsPatch, environmentId = ID) =>
      runAtomCommand(registry, queue.command, { environmentId, input: { patch } }),
    count: () => sent,
  };
}

it("persists offline edits, restores their preview after reload, and replays in order", async () => {
  const stored = new Map<EnvironmentId, string>();
  const snoozePresets: ServerSettings["snoozePresets"] = [
    { kind: "at", day: "today", time: "17:00" },
    { kind: "at", day: "today", time: "20:00" },
  ];
  {
    using h = harness(stored);
    await h.save({ snoozePresets });
    await h.save({
      sidebarAutoSettleAfterDays: 12,
      automaticGitFetchInterval: Duration.seconds(45),
    });
    expect(h.settings().snoozePresets).toEqual(snoozePresets);
    expect(h.count()).toBe(0);
  }
  using h = harness(stored);
  expect(h.settings().snoozePresets).toEqual(snoozePresets);
  expect(h.settings().sidebarAutoSettleAfterDays).toBe(12);
  expect(Duration.toMillis(h.settings().automaticGitFetchInterval)).toBe(45_000);
  h.connect();
  const first = await h.next();
  expect(first.patch).toEqual({ snoozePresets });
  const firstSaved = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, first.patch);
  first.reply(AsyncResult.success(firstSaved));
  const second = await h.next();
  expect(second.patch).toEqual({
    sidebarAutoSettleAfterDays: 12,
    automaticGitFetchInterval: Duration.seconds(45),
  });
  const saved = applyServerSettingsPatch(firstSaved, second.patch);
  second.reply(AsyncResult.success(saved));
  await h.drained;
  expect(stored.get(ID)).toBe("[]");
  expect(h.settings().snoozePresets).toEqual(snoozePresets);
  h.registry.set(h.source(ID), { settings: saved } as ServerConfig);
  expect(h.settings()).toBe(saved);
  const newer = { ...saved, sidebarAutoSettleAfterDays: 30 };
  h.registry.set(h.source(ID), { settings: newer } as ServerConfig);
  expect(h.settings()).toBe(newer);
});

it("keeps environments separate and retains work when the connection drops during replay", async () => {
  using h = harness();
  await h.save({ sidebarAutoSettleAfterDays: 12 });
  await h.save({ sidebarAutoSettleAfterDays: 25 }, OTHER);
  h.connect();
  const lost = await h.next();
  h.disconnect();
  lost.reply(AsyncResult.failure(Cause.fail(new Error("disconnected"))));
  h.connect(OTHER);
  const other = await h.next();
  expect(other.environmentId).toBe(OTHER);
  expect(other.patch.sidebarAutoSettleAfterDays).toBe(25);
  other.reply(AsyncResult.success(applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, other.patch)));
  await h.drained;
  expect(JSON.parse(h.stored.get(ID)!)).toHaveLength(1);
  h.connect();
  const retried = await h.next();
  expect(retried.patch).toEqual(lost.patch);
  retried.reply(
    AsyncResult.success(applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, retried.patch)),
  );
});

it.each(["rejected", "unsupported"])("reverts and reports a %s queued edit", async (reason) => {
  using h = harness();
  await h.save({ sidebarAutoSettleAfterDays: 12 });
  h.connect();
  const request = await h.next();
  request.reply(
    reason === "rejected"
      ? AsyncResult.failure(Cause.fail(new Error("permission revoked")))
      : AsyncResult.success(DEFAULT_SERVER_SETTINGS),
  );
  await h.drained;
  expect(h.settings().sidebarAutoSettleAfterDays).toBe(
    DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays,
  );
  expect(h.failures).toHaveLength(1);
});

it("accepts an active save into the queue when the connection drops", async () => {
  using h = harness();
  h.connect();
  const saving = h.save({ sidebarAutoSettleAfterDays: 12 });
  const interrupted = await h.next();
  h.disconnect();
  interrupted.reply(AsyncResult.failure(Cause.fail(new Error("disconnected"))));
  expect((await saving)._tag).toBe("Success");
  expect(h.settings().sidebarAutoSettleAfterDays).toBe(12);
  h.connect();
  const retried = await h.next();
  expect(retried.patch).toEqual(interrupted.patch);
  retried.reply(
    AsyncResult.success(applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, retried.patch)),
  );
  await h.drained;
  expect(h.failures).toEqual([]);
});
