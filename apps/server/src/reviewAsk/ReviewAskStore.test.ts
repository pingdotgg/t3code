import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { SlackChannelId, SlackUserId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ReviewAskStore from "./ReviewAskStore.ts";

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-review-ask-store-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const storeFile = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return path.join(config.stateDir, "review-asks.json");
});

const ADA = SlackUserId.make("U0000000002");

const record: ReviewAskStore.ReviewAskRecord = {
  threadId: ThreadId.make("thread-1"),
  prUrl: "https://gitlab.example.com/group/app/-/merge_requests/7",
  dismissed: false,
  ask: {
    reviewer: { slackUserId: ADA, name: "Ada Park" },
    where: { kind: "dm" },
    channelId: SlackChannelId.make("D0000000001"),
    state: "waiting",
    message: "<@U0000000002> could you review this?",
    askedHeadSha: "abc123",
    askedAt: "2026-12-03T10:00:00.000Z",
    sentAt: "2026-12-03T10:00:00.000Z",
    permalink: "https://example.slack.com/archives/D0000000001/p1",
  },
};

const captureLogs = () => {
  const messages: Array<{ readonly level: string; readonly message: unknown }> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    messages.push({ level: logLevel, message });
  });
  return { messages, layer: Logger.layer([logger], { mergeWithExisting: false }) };
};

it.effect("reads as empty when no file exists yet", () =>
  Effect.gen(function* () {
    const store = yield* ReviewAskStore.make;
    expect(yield* store.read).toEqual({ records: [], mappings: {} });
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps records and mappings in review-asks.json across a restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* storeFile;
    const first = yield* ReviewAskStore.make;
    yield* first.modify((data) => [
      undefined,
      {
        records: [record],
        mappings: { ...data.mappings, "ada.park": ADA },
      },
    ]);

    expect(yield* fs.exists(file)).toBe(true);
    expect(yield* fs.exists(`${file}.tmp`)).toBe(false);

    const restarted = yield* ReviewAskStore.make;
    expect(yield* restarted.read).toEqual({
      records: [record],
      mappings: { "ada.park": "U0000000002" },
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("an unreadable file reads as empty and logs one warning", () => {
  const logs = captureLogs();
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(yield* storeFile, "{not json");

    const store = yield* ReviewAskStore.make;
    expect(yield* store.read).toEqual({ records: [], mappings: {} });
    yield* store.read;
    expect(logs.messages.filter((entry) => entry.level === "Warn")).toHaveLength(1);
  }).pipe(Effect.provide(Layer.merge(layer, logs.layer)));
});

it.effect("a file whose records do not match the schema reads as empty", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(
      yield* storeFile,
      JSON.stringify({ records: [{ threadId: "t", prUrl: "" }], mappings: {} }),
    );
    const store = yield* ReviewAskStore.make;
    expect(yield* store.read).toEqual({ records: [], mappings: {} });
  }).pipe(Effect.provide(layer)),
);

it.effect("a change that returns the same data writes no file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const store = yield* ReviewAskStore.make;
    const result = yield* store.modify((data) => ["unchanged", data]);
    expect(result).toBe("unchanged");
    expect(yield* fs.exists(yield* storeFile)).toBe(false);
  }).pipe(Effect.provide(layer)),
);
