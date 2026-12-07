import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { CommandId, ProviderInstanceId, ThreadId, type ProjectId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { ScenarioError } from "./shell.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const uuid = Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4());

const seed = Effect.fn("scenario.seedProjectHistory")(
  function* (origin: string, atlasPath: string, beaconPath: string) {
    const client = yield* rpcClient(T3_HOME, origin);
    const shell = yield* client["orchestration.subscribeShell"]({}).pipe(Stream.runHead);
    const projects = Option.match(shell, {
      onNone: () => [],
      onSome: (item) => (item.kind === "snapshot" ? item.snapshot.projects : []),
    });
    const atlas = projects.find((project) => project.workspaceRoot === atlasPath);
    const beacon = projects.find((project) => project.workspaceRoot === beaconPath);
    if (atlas === undefined || beacon === undefined) {
      return yield* new ScenarioError({ message: "Could not find the two project fixtures" });
    }
    const create = Effect.fn("scenario.createConversation")(function* (
      projectId: ProjectId,
      title: string,
    ) {
      const threadId = ThreadId.make(yield* uuid);
      yield* client["orchestration.dispatchCommand"]({
        type: "thread.create",
        commandId: CommandId.make(yield* uuid),
        threadId,
        projectId,
        title,
        modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "multi-turn" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      return threadId;
    });
    const settle = Effect.fn("scenario.settleConversation")(function* (threadId: ThreadId) {
      yield* client["orchestration.dispatchCommand"]({
        type: "thread.settle",
        commandId: CommandId.make(yield* uuid),
        threadId,
      });
    });
    const tagPrivate = Effect.fn("scenario.tagPrivateConversation")(function* (threadId: ThreadId) {
      yield* client["orchestration.dispatchCommand"]({
        type: "thread.tag.set",
        commandId: CommandId.make(yield* uuid),
        threadId,
        tag: "private",
        tagged: true,
      });
    });
    const oldest = yield* create(atlas.id, "Oldest release");
    yield* settle(oldest);
    for (const name of ["Release prep", "Older release notes", "Previous release"]) {
      const threadId = yield* create(atlas.id, name);
      yield* settle(threadId);
      if (name !== "Release prep") yield* tagPrivate(threadId);
    }
    const earlier = yield* create(atlas.id, "Earlier release");
    yield* settle(earlier);
    // Beacon fills the environment-wide window. Atlas still has its own recent rows.
    for (let index = 1; index <= 25; index += 1) {
      yield* settle(yield* create(beacon.id, `Beacon release ${index}`));
    }
    const atlasThread = yield* create(atlas.id, "Review release");
    yield* tagPrivate(atlasThread);
    const beaconThread = yield* create(beacon.id, "Review release");
    return { oldest, earlier, atlasThread, beaconThread };
  },
  Effect.scoped,
  Effect.provide(NodeCrypto.layer),
);

test(
  "Settling an open conversation keeps it readable and reachable with its project",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const atlas = await t3.project("Atlas");
    const beacon = await t3.project("Beacon");
    const { oldest, earlier, atlasThread, beaconThread } = await runPromise(
      seed(app.baseUrl ?? "", atlas, beacon),
    );
    await t3.open({ threadId: atlasThread });

    const atlasRow = screen.getByRole("button", /^Review release,.*Atlas$/);
    const beaconRow = screen.getByRole("button", /^Review release,.*Beacon$/);
    await expect(screen.getByRole("button", /^Oldest release,.*Atlas$/)).toHaveCount(0);
    await screen.getByRole("button", /^Earlier release,.*Atlas$/).press("Enter");
    await expect(browser).toHaveURL(new RegExp(`/${earlier}$`));
    await expect(screen.getByRole("heading", "Earlier release")).toBeVisible();
    await atlasRow.tap();
    const nextRecent = screen.getByRole("button", /^Release prep,.*Atlas$/);
    await expect(nextRecent).toHaveCount(0);
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.archive",
          commandId: CommandId.make(yield* uuid),
          threadId: earlier,
        });
      }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
    );
    await expect(nextRecent).toBeVisible();
    await atlasRow.hover();
    await atlasRow.getByRole("button", "Settle thread", { exact: true }).tap();
    await screen.getByRole("button", /to undo|^Undo$/).waitFor();
    await app.screenshot("settled-conversation");
    await expect(screen.getByRole("button", "Un-settle", { exact: true })).toBeVisible();
    await expect(browser).toHaveURL(new RegExp(`/${atlasThread}$`));

    await beaconRow.tap();
    await expect(browser).toHaveURL(new RegExp(`/${beaconThread}$`));
    await expect(atlasRow).toBeVisible();
    await atlasRow.tap();
    await expect(browser).toHaveURL(new RegExp(`/${atlasThread}$`));

    const oldestInSidebar = screen.getByRole("button", /^Oldest release,.*Atlas$/);
    await expect(oldestInSidebar).toHaveCount(0);
    const hidePrivateConversations = (hideTaggedThreads: boolean) =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({
            patch: { hideTaggedThreads, hiddenThreadTags: ["private"] },
          });
        }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
      );
    await hidePrivateConversations(true);
    await expect(atlasRow).toHaveCount(0);
    await expect(oldestInSidebar).toBeVisible();
    await oldestInSidebar.press("Enter");
    await expect(browser).toHaveURL(new RegExp(`/${oldest}$`));
    await app.screenshot("project-recent-conversations-with-hidden-tags");
    await hidePrivateConversations(false);
    await expect(atlasRow).toBeVisible();
    await atlasRow.tap();
    await expect(oldestInSidebar).toHaveCount(0);

    await screen.getByRole("button", "Beacon", { exact: true }).tap();
    const more = screen.getByRole("button", "Show more", { exact: true });
    const less = screen.getByRole("button", "Show less", { exact: true });
    await app.screenshot("project-history");
    await expect(more).toHaveCount(1);
    await more.tap();
    await expect(oldestInSidebar).toBeVisible();
    await expect(less).toBeVisible();
    await less.tap();
    await expect(oldestInSidebar).toHaveCount(0);
    await more.tap();
    await oldestInSidebar.tap();
    await expect(browser).toHaveURL(new RegExp(`/${oldest}$`));
    await expect(screen.getByRole("heading", "Oldest release")).toBeVisible();
  },
);
