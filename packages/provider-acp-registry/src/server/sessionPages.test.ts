import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import type { AcpRegistryListSessionsResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { makeAcpRegistrySessionPages } from "./sessionPages.ts";

const cwd = "/workspace/demo";
const range = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, index) => `native-${first + index}`);

const agentPage = (
  sessionIds: ReadonlyArray<string>,
  nextCursor: string | null,
): AcpRegistryListSessionsResult => ({
  sessions: sessionIds.map((sessionId) => ({
    sessionId,
    cwd,
    additionalDirectories: [],
    title: null,
    updatedAt: null,
    importedThreadId: null,
  })),
  ...(nextCursor !== null && nextCursor.length > 2_048
    ? { nextCursor: null, longNextCursor: nextCursor }
    : { nextCursor }),
  canLoad: true,
  canResume: false,
  canDelete: true,
});

const makeAgent = (pages: Record<string, AcpRegistryListSessionsResult>) => {
  const requested: Array<string | undefined> = [];
  const fetch = (cursor: string | undefined) => {
    requested.push(cursor);
    const page = pages[cursor ?? ""];
    return page === undefined ? Effect.die(`unexpected cursor ${cursor}`) : Effect.succeed(page);
  };
  return { requested, fetch };
};

const listAll = Effect.fn(function* (
  pages: Effect.Success<typeof makeAcpRegistrySessionPages>,
  fetch: ReturnType<typeof makeAgent>["fetch"],
) {
  const listed: Array<ReadonlyArray<string>> = [];
  let cursor: string | undefined;
  do {
    const page = yield* pages.list({ cwd, ...(cursor === undefined ? {} : { cursor }) }, fetch);
    listed.push(page.sessions.map(({ sessionId }) => sessionId));
    cursor = page.nextCursor ?? page.longNextCursor ?? undefined;
  } while (cursor !== undefined && listed.length < 10);
  assert.isUndefined(cursor);
  return listed;
});

const longCursor = "c".repeat(2_048);
const longOlder = "o".repeat(4_096);

it.effect("passes agent pages and their cursors through exactly, even ones shaped like ours", () =>
  Effect.gen(function* () {
    const pages = yield* makeAcpRegistrySessionPages;
    const agent = makeAgent({
      "": agentPage(range(1, 257), "t3-sessions-native-page-2"),
      "t3-sessions-native-page-2": agentPage(["native-258"], null),
    });
    assert.deepStrictEqual(yield* listAll(pages, agent.fetch), [
      range(1, 256),
      ["native-257"],
      ["native-258"],
    ]);
    assert.deepStrictEqual(agent.requested, [undefined, "t3-sessions-native-page-2"]);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect.each([
  { size: 257, expected: [["native-0"], range(1, 256), ["native-257"], ["native-258"]] },
  {
    size: 513,
    expected: [["native-0"], range(1, 256), range(257, 512), ["native-513"], ["native-514"]],
  },
])(
  "splits an agent page of $size sessions reached through a maximum-length cursor",
  ({ size, expected }) =>
    Effect.gen(function* () {
      const pages = yield* makeAcpRegistrySessionPages;
      const agent = makeAgent({
        "": agentPage(["native-0"], longCursor),
        [longCursor]: agentPage(range(1, size), longOlder),
        [longOlder]: agentPage([`native-${size + 1}`], null),
      });
      assert.deepStrictEqual(yield* listAll(pages, agent.fetch), expected);
      assert.deepStrictEqual(agent.requested, [undefined, longCursor, longOlder]);
    }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("serves the rest of a large page from the response the user already saw", () =>
  Effect.gen(function* () {
    const pages = yield* makeAcpRegistrySessionPages;
    const pagesByCursor: Record<string, AcpRegistryListSessionsResult> = {
      "": agentPage(range(1, 257), null),
    };
    const agent = makeAgent(pagesByCursor);
    const first = yield* pages.list({ cwd }, agent.fetch);
    assert.deepStrictEqual(
      first.sessions.map(({ sessionId }) => sessionId),
      range(1, 256),
    );
    pagesByCursor[""] = agentPage(["native-new", ...range(2, 257)], null);
    yield* pages.forgetSession("native-unrelated");
    const rest = yield* pages.list({ cwd, cursor: first.nextCursor ?? "" }, agent.fetch);
    assert.deepStrictEqual(
      rest.sessions.map(({ sessionId }) => sessionId),
      ["native-257"],
    );
    assert.isNull(rest.nextCursor);
    assert.deepStrictEqual(agent.requested, [undefined]);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("drops a deleted session from the rest of a large page", () =>
  Effect.gen(function* () {
    const pages = yield* makeAcpRegistrySessionPages;
    const agent = makeAgent({ "": agentPage(range(1, 258), null) });
    const first = yield* pages.list({ cwd }, agent.fetch);
    yield* pages.forgetSession("native-257");
    const rest = yield* pages.list({ cwd, cursor: first.nextCursor ?? "" }, agent.fetch);
    assert.deepStrictEqual(
      rest.sessions.map(({ sessionId }) => sessionId),
      ["native-258"],
    );
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("asks to list again when the rest of a large page expired or names another project", () =>
  Effect.gen(function* () {
    const pages = yield* makeAcpRegistrySessionPages;
    const agent = makeAgent({ "": agentPage(range(1, 257), null) });
    const first = yield* pages.list({ cwd }, agent.fetch);
    const cursor = first.nextCursor ?? "";
    const otherProject = yield* pages
      .list({ cwd: "/workspace/other", cursor }, agent.fetch)
      .pipe(Effect.flip);
    assert.strictEqual(otherProject.message, "The ACP session list expired. List sessions again.");
    yield* TestClock.adjust("11 minutes");
    const expired = yield* pages.list({ cwd, cursor }, agent.fetch).pipe(Effect.flip);
    assert.strictEqual(expired.message, "The ACP session list expired. List sessions again.");
    yield* pages.list({ cwd }, agent.fetch);
    const pruned = yield* pages.list({ cwd, cursor }, agent.fetch).pipe(Effect.flip);
    assert.strictEqual(pruned.message, "The ACP session list expired. List sessions again.");
    assert.deepStrictEqual(agent.requested, [undefined, undefined]);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("asks to list again when another page store issued the cursor", () =>
  Effect.gen(function* () {
    const agent = makeAgent({ "": agentPage(range(1, 257), null) });
    const first = yield* (yield* makeAcpRegistrySessionPages).list({ cwd }, agent.fetch);
    const rebuilt = yield* makeAcpRegistrySessionPages;
    const rest = yield* rebuilt
      .list({ cwd, cursor: first.nextCursor ?? "" }, agent.fetch)
      .pipe(Effect.flip);
    assert.strictEqual(rest.message, "The ACP session list expired. List sessions again.");
    assert.deepStrictEqual(agent.requested, [undefined]);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect.each([15, 16])(
  "serves the rest of a large page after $0 newer lists only while it is kept",
  (newerLists) =>
    Effect.gen(function* () {
      const pages = yield* makeAcpRegistrySessionPages;
      const agent = makeAgent({ "": agentPage(range(1, 257), null) });
      const first = yield* pages.list({ cwd }, agent.fetch);
      yield* Effect.repeat(pages.list({ cwd }, agent.fetch), { times: newerLists - 1 });
      const rest = yield* pages
        .list({ cwd, cursor: first.nextCursor ?? "" }, agent.fetch)
        .pipe(Effect.result);
      if (newerLists < 16) {
        assert.deepStrictEqual(
          rest._tag === "Success" && rest.success.sessions.map(({ sessionId }) => sessionId),
          ["native-257"],
        );
      } else {
        assert.strictEqual(
          rest._tag === "Failure" && rest.failure.message,
          "The ACP session list expired. List sessions again.",
        );
      }
      assert.deepStrictEqual(agent.requested, Array(newerLists + 1).fill(undefined));
    }).pipe(Effect.provide(NodeCrypto.layer)),
);
