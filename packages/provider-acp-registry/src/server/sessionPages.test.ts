import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import type { AcpRegistryListSessionsResult } from "@dume/contracts/acpRegistry";
import * as Effect from "effect/Effect";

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

it.effect("passes agent pages and their cursors through exactly, even ones shaped like ours", () =>
  Effect.gen(function* () {
    const pages = yield* makeAcpRegistrySessionPages;
    const agent = makeAgent({
      "": agentPage(range(1, 257), "dume-sessions-native-page-2"),
      "dume-sessions-native-page-2": agentPage(["native-258"], null),
    });
    assert.deepStrictEqual(yield* listAll(pages, agent.fetch), [
      range(1, 256),
      ["native-257"],
      ["native-258"],
    ]);
    assert.deepStrictEqual(agent.requested, [undefined, "dume-sessions-native-page-2"]);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);
