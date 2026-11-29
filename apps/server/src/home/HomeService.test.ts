import { expect, it } from "@effect/vitest";
import {
  DEFAULT_HOME_ID,
  EnvironmentId,
  HomeId,
  type HomeWatchEvent,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HomeService from "./HomeService.ts";

const environmentId = EnvironmentId.make("hub");
const homeProjectId = ProjectId.make("home-project");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
const target = { homeId: DEFAULT_HOME_ID };
const enableHome = { homeId: DEFAULT_HOME_ID, modelSelection };

const isHome = (threadId: ThreadId) =>
  HomeService.HomeService.pipe(
    Effect.flatMap((home) => home.homeOf(threadId)),
    Effect.map(Option.isSome),
  );

const makeHome = (config: Partial<ServerConfig.ServerConfig["Service"]> = { mode: "desktop" }) => {
  // Sends to fail before one succeeds, to model a Home that cannot be woken yet.
  const sendFailures = { remaining: 0 };
  const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
  const sent: Array<ThreadManagement.ThreadManagementSendInput> = [];
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  // Threads with a running turn, to model a Home that is busy when it is replaced.
  const running = new Set<string>();
  const projects: Array<{ id: string; name: string; instructions: string | undefined }> = [];
  const removedProjects: Array<string> = [];
  const shell = (threadId: ThreadId) =>
    ({
      id: threadId,
      projectId: homeProjectId,
      modelSelection,
      deletedAt: null,
      archivedAt: null,
      activeRunId: running.has(threadId) ? "run" : null,
    }) as unknown as OrchestrationV2ThreadShell;
  // provideMerge, so a test reads the same settings Home writes.
  const layer = HomeService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeCrypto.layer,
        Layer.succeed(ServerConfig.ServerConfig, config as ServerConfig.ServerConfig["Service"]),
        ServerSettings.layerTest(),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          ensureHomeProject: (home, instructions) => {
            projects.push({ id: home.id, name: home.name, instructions });
            return Effect.succeed({ projectId: homeProjectId, workspaceRoot: `/${home.id}` });
          },
          removeHomeProject: (homeId) => {
            removedProjects.push(homeId);
            return Effect.void;
          },
        }),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({
          launch: (input) => {
            launched.push(input);
            return Effect.succeed({ threadId: input.threadId } as ThreadLaunch.ThreadLaunchResult);
          },
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (threadId) => Effect.succeed(shell(threadId)),
          sendToThread: (input) => {
            if (sendFailures.remaining > 0) {
              sendFailures.remaining -= 1;
              return Effect.fail(
                new ThreadManagement.ThreadManagementThreadArchivedError({
                  threadId: input.threadId,
                }),
              );
            }
            sent.push(input);
            return Effect.succeed({} as ThreadManagement.ThreadManagementSendResult);
          },
          dispatch: (command) => {
            dispatched.push(command);
            return Effect.succeed({} as never);
          },
        }),
      ),
    ),
  );
  return { layer, launched, sent, dispatched, sendFailures, running, projects, removedProjects };
};

const event = (threadId: string, kind: HomeWatchEvent["kind"]): HomeWatchEvent => ({
  environmentId,
  threadId: ThreadId.make(threadId),
  title: `Thread ${threadId}`,
  kind,
});

it.effect("enables one full-access Home thread and grants only that thread", () => {
  const { layer, launched } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const first = yield* home.enable(enableHome);
    const second = yield* home.enable(enableHome);
    expect(second.threadId).toBe(first.threadId);
    expect(launched).toHaveLength(1);
    expect(launched[0]).toMatchObject({ runtimeMode: "full-access", projectId: homeProjectId });
    expect(yield* isHome(first.threadId)).toBe(true);
    expect(yield* isHome(ThreadId.make("other"))).toBe(false);
  }).pipe(Effect.provide(layer));
});

it.effect("turning Home off revokes its reach at once", () => {
  const { layer } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const { threadId } = yield* home.enable(enableHome);
    yield* home.updateWatches(threadId, (current) =>
      HomeService.addWatch(current, {
        environmentId,
        threadId: ThreadId.make("a"),
        reason: "requested",
      }),
    );
    yield* home.disable(target);
    expect(yield* isHome(threadId)).toBe(false);
    const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
    expect(settings.homes).toEqual([
      { id: "home", name: "Home", threadId: null, watchAll: false, watches: [] },
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect("wakes Home only for watched threads and ends watches on settle", () => {
  const { layer, sent } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const { threadId } = yield* home.enable(enableHome);
    for (const id of ["watched", "ending"]) {
      yield* home.updateWatches(threadId, (current) =>
        HomeService.addWatch(current, {
          environmentId,
          threadId: ThreadId.make(id),
          reason: "launched",
        }),
      );
    }
    yield* home.report({
      events: [
        event("watched", "question"),
        event("unwatched", "completed"),
        event("ending", "ended"),
      ],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ threadId, mode: "auto", createdBy: "system" });
    expect(sent[0]!.text).toContain(
      '- Asks a question: "Thread watched" on hub (environmentId hub, threadId watched)',
    );
    expect(sent[0]!.text).not.toContain("unwatched");
    const after = yield* home.updateWatches(threadId, (current) => current);
    expect(after.watches.map((watch) => watch.threadId)).toEqual(["watched"]);
  }).pipe(Effect.provide(layer));
});

it.effect("keeps a watch that ends in a batch until the batch is delivered", () => {
  const { layer, sent, sendFailures } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const { threadId } = yield* home.enable(enableHome);
    yield* home.updateWatches(threadId, (current) =>
      HomeService.addWatch(current, {
        environmentId,
        threadId: ThreadId.make("done"),
        reason: "launched",
      }),
    );
    const batch = { events: [event("done", "completed"), event("done", "ended")] };
    sendFailures.remaining = 1;
    yield* home.report(batch).pipe(Effect.flip);
    expect((yield* home.updateWatches(threadId, (current) => current)).watches).toHaveLength(1);
    yield* home.report(batch);
    expect(sent).toHaveLength(1);
    expect((yield* home.updateWatches(threadId, (current) => current)).watches).toHaveLength(0);
  }).pipe(Effect.provide(layer));
});

it.effect("a Home thread that a fresh start replaced cannot change watches", () => {
  const { layer } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const { threadId: old } = yield* home.enable(enableHome);
    yield* home.startFresh(target);
    const error = yield* home
      .updateWatches(old, (current) => ({ ...current, watchAll: true }))
      .pipe(Effect.flip);
    expect(error.message).toContain("no longer Home");
  }).pipe(Effect.provide(layer));
});

it.effect("turning Home off holds the old Home's queue, then stops its run", () => {
  const { layer, dispatched, running } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const { threadId: idle } = yield* home.enable(enableHome);
    yield* home.disable(target);
    expect(dispatched).toMatchObject([{ type: "queue.hold", threadId: idle }]);

    dispatched.length = 0;
    const { threadId: busy } = yield* home.enable(enableHome);
    running.add(busy);
    yield* home.disable(target);
    expect(dispatched).toMatchObject([
      { type: "queue.hold", threadId: busy },
      { type: "run.interrupt", threadId: busy },
    ]);
    // Each command needs its own id; a reused id would replay the hold's receipt.
    expect(dispatched[0]?.commandId).not.toBe(dispatched[1]?.commandId);
  }).pipe(Effect.provide(layer));
});

it.effect("watching everything never wakes Home for its own thread", () => {
  const { layer, sent } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const { threadId } = yield* home.enable(enableHome);
    yield* home.updateWatches(threadId, (current) => ({ ...current, watchAll: true }));
    yield* home.report({ events: [event(threadId, "completed")] });
    expect(sent).toHaveLength(0);
    yield* home.report({ events: [event("anything", "failed")] });
    expect(sent).toHaveLength(1);
  }).pipe(Effect.provide(layer));
});

it.effect("starting fresh moves the grant to a new thread and settles the old one", () => {
  const { layer, dispatched } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const first = yield* home.enable(enableHome);
    const fresh = yield* home.startFresh(target);
    expect(fresh.threadId).not.toBe(first.threadId);
    expect(yield* isHome(first.threadId)).toBe(false);
    expect(yield* isHome(fresh.threadId)).toBe(true);
    expect(dispatched).toMatchObject([
      { type: "queue.hold", threadId: first.threadId },
      { type: "thread.settle", threadId: first.threadId },
    ]);
  }).pipe(Effect.provide(layer));
});

it("keeps the launched reason when a thread is watched again", () => {
  const threadId = ThreadId.make("t");
  const launched = HomeService.addWatch(
    { threadId: null, watchAll: false, watches: [] },
    { environmentId, threadId, reason: "launched" },
  );
  expect(HomeService.addWatch(launched, { environmentId, threadId, reason: "requested" })).toBe(
    launched,
  );
});

it.effect("runs Home on a web-mode server started with Home enabled", () => {
  const { layer, launched } = makeHome({ mode: "web", homeEnabled: true });
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    expect(home.available).toBe(true);
    const { threadId } = yield* home.enable(enableHome);
    expect(launched).toHaveLength(1);
    expect(yield* isHome(threadId)).toBe(true);
  }).pipe(Effect.provide(layer));
});

it.effect("refuses Home on a web-mode server started without it", () => {
  const { layer, launched } = makeHome({ mode: "web" });
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    expect(home.available).toBe(false);
    const error = yield* home.enable(enableHome).pipe(Effect.flip);
    expect(error._tag).toBe("HomeUnavailableError");
    expect(launched).toHaveLength(0);
  }).pipe(Effect.provide(layer));
});

const group = (name: string, instructions = "") => ({ name, instructions, modelSelection });

it.effect("wakes each Home only for the chats it watches", () => {
  const { layer, sent } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const main = yield* home.enable(enableHome);
    const work = yield* home.create(group("Automations"));
    yield* home.watch({ homeId: DEFAULT_HOME_ID, environmentId, threadId: ThreadId.make("a") });
    yield* home.watch({ homeId: work.homeId, environmentId, threadId: ThreadId.make("b") });
    yield* home.report({ events: [event("a", "completed"), event("b", "failed")] });
    expect(sent.map((message) => message.threadId)).toEqual([main.threadId, work.threadId]);
    expect(sent[0]!.text).toContain("threadId a");
    expect(sent[0]!.text).not.toContain("threadId b");
    expect(sent[1]!.text).toContain("threadId b");
    expect(sent[1]!.text).not.toContain("threadId a");
  }).pipe(Effect.provide(layer));
});

it.effect("a Home watching everything is never woken by another Home's thread", () => {
  const { layer, sent } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const main = yield* home.enable(enableHome);
    const work = yield* home.create(group("Automations"));
    yield* home.updateWatches(work.threadId, (current) => ({ ...current, watchAll: true }));
    yield* home.report({ events: [event(main.threadId, "completed")] });
    expect(sent).toHaveLength(0);
  }).pipe(Effect.provide(layer));
});

it.effect("turning one Home off leaves the other's grant and watches", () => {
  const { layer } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const main = yield* home.enable(enableHome);
    const work = yield* home.create(group("Automations"));
    yield* home.watch({ homeId: work.homeId, environmentId, threadId: ThreadId.make("b") });
    yield* home.disable(target);
    expect(yield* isHome(main.threadId)).toBe(false);
    expect(yield* isHome(work.threadId)).toBe(true);
    const after = yield* home.updateWatches(work.threadId, (current) => current);
    expect(after.watches.map((watch) => watch.threadId)).toEqual(["b"]);
    yield* home.disable({ homeId: work.homeId });
    expect(yield* isHome(work.threadId)).toBe(false);
    const { homes } = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
    // A group turned off is kept, so it can be turned on again.
    expect(homes.map((entry) => [entry.id, entry.threadId])).toEqual([
      ["home", null],
      ["automations", null],
    ]);
    const again = yield* home.enable({ homeId: work.homeId, modelSelection });
    expect(yield* isHome(again.threadId)).toBe(true);
  }).pipe(Effect.provide(layer));
});

it.effect("creating groups names each by a unique slug and seeds its instructions", () => {
  const { layer, projects, launched } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const first = yield* home.create(group("Harness changes", "Owns the eval harness."));
    const second = yield* home.create(group("Harness  Changes!"));
    const named = yield* home.create(group("Home"));
    expect([first.homeId, second.homeId, named.homeId]).toEqual([
      "harness-changes",
      "harness-changes-2",
      "home-2",
    ]);
    expect(projects[0]).toEqual({
      id: "harness-changes",
      name: "Harness changes",
      instructions: "Owns the eval harness.",
    });
    expect(launched[0]).toMatchObject({ title: "Harness changes", runtimeMode: "full-access" });
    expect(yield* isHome(first.threadId)).toBe(true);
  }).pipe(Effect.provide(layer));
});

it.effect("removing a group revokes it and forgets it, and Home itself cannot be removed", () => {
  const { layer, dispatched, removedProjects } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    yield* home.enable(enableHome);
    const work = yield* home.create(group("Automations"));
    yield* home.remove({ homeId: work.homeId });
    expect(removedProjects).toEqual(["automations"]);
    expect(yield* isHome(work.threadId)).toBe(false);
    expect(dispatched).toMatchObject([{ type: "queue.hold", threadId: work.threadId }]);
    const { homes } = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
    expect(homes.map((entry) => entry.id)).toEqual(["home"]);
    const error = yield* home.remove(target).pipe(Effect.flip);
    expect(error.message).toContain("cannot be removed");
    expect(removedProjects).toEqual(["automations"]);
    const missing = yield* home
      .enable({ homeId: HomeId.make("automations"), modelSelection })
      .pipe(Effect.flip);
    expect(missing.message).toContain("no longer exists");
  }).pipe(Effect.provide(layer));
});

it.effect("a Home that was on before groups stays on after the settings migrate", () => {
  const { layer, launched } = makeHome();
  const homeThreadId = ThreadId.make("home:before");
  return Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    // What an older settings file reads as, once migrated on read.
    yield* settings.updateSettings({
      homes: [
        {
          id: DEFAULT_HOME_ID,
          name: "Home",
          threadId: homeThreadId,
          watchAll: false,
          watches: [{ environmentId, threadId: ThreadId.make("w"), reason: "launched" }],
        },
      ],
    });
    const home = yield* HomeService.HomeService;
    expect(yield* isHome(homeThreadId)).toBe(true);
    expect((yield* home.enable(enableHome)).threadId).toBe(homeThreadId);
    expect(launched).toHaveLength(0);
  }).pipe(Effect.provide(layer));
});

it.effect("a thread a group launches is watched by that group alone", () => {
  const { layer, sent } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    yield* home.enable(enableHome);
    const work = yield* home.create(group("Automations"));
    // What t3_thread_launch does for the calling Home before it launches.
    yield* home.updateWatches(work.threadId, (current) =>
      HomeService.addWatch(current, {
        environmentId,
        threadId: ThreadId.make("launched"),
        reason: "launched",
      }),
    );
    const { homes } = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
    expect(homes.map((entry) => [entry.id, entry.watches.length])).toEqual([
      ["home", 0],
      ["automations", 1],
    ]);
    yield* home.report({ events: [event("launched", "completed")] });
    expect(sent.map((message) => message.threadId)).toEqual([work.threadId]);
  }).pipe(Effect.provide(layer));
});
