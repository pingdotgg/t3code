import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";
import * as TestClock from "effect/testing/TestClock";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as Runtime from "./WorkflowRuntime.ts";
import { readScout, readSeenWindow } from "../../workflow-bundles/frame-x/scout-import.ts";
import * as Api from "./api.ts";
import * as Engine from "./WorkflowEngine.ts";
import * as Workflows from "./Workflows.ts";
import { WorkflowAgents } from "./WorkflowAgents.ts";
import M110 from "../persistence/Migrations/110_Workflows.ts";
import M113 from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import M115 from "../persistence/Migrations/115_WorkflowRunTags.ts";
import M117 from "../persistence/Migrations/117_WorkflowMailSender.ts";
import M118 from "../persistence/Migrations/118_WorkflowPools.ts";
import M119 from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import M122 from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import M123 from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import { createWorkflows } from "../../workflow-bundles/frame-x/workflow.ts";
import {
  PREFIX,
  REVIEWED_RELEASE_HASH,
  REVIEWED_SITE_HASH,
  draftFor,
  exclusion,
  schemas,
  type Post,
  type Sources,
} from "../../workflow-bundles/frame-x/domain.ts";
import { createReader, type Reader } from "../../workflow-bundles/frame-x/reader.ts";

const NOW = "2026-12-03T00:00:00.000Z";
const source: Sources = {
  site: "Install any APK you have, no Android SDK needed. Send your clipboard to the headset's desktop.",
  release: "Hardware smoke: unverified.",
  releaseTag: "v0.4.62",
  releaseUrl: "https://github.com/saphid/frame-control/releases/tag/v0.4.62",
  siteHash: REVIEWED_SITE_HASH,
  releaseHash: REVIEWED_RELEASE_HASH,
  fetchedAt: NOW,
};
const post = (id = "1001", changes: Partial<Post> = {}): Post => ({
  id,
  authorId: "501",
  handle: "owner",
  language: "en",
  text: "My Steam Frame: how can I install an APK?",
  createdAt: "2026-12-02T20:00:00.000Z",
  rootAuthorId: "501",
  rootHandle: "owner",
  lane: "outreach",
  ...changes,
});
const S = schemas(Api.Schema);
const readerOf = (posts: ReadonlyArray<Post>): Reader => ({
  streams: async () => ["only"],
  page: async () => ({ posts, nextToken: null }),
  post: async (id, lane) => {
    const found = posts.find((post) => post.id === id);
    if (!found) throw new Error("deleted");
    return { ...found, lane };
  },
  contactPage: async () => ({ replies: [], newestId: null, nextToken: null }),
  sources: async () => source,
  blockedIds: async () => ["999"],
  history: async () => ({ complete: true, replied: false }),
  now: () => NOW,
});

const harness = Effect.fnUntraced(function* (reader: Reader, api: typeof Api = Api) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "frame-x-proof-" });
  const database = NodeSqliteClient.layer({ filename: `${directory}/inbox.sqlite` });
  yield* Effect.provide(
    Effect.forEach([M110, M113, M115, M117, M118, M119, M122, M123], (migration) => migration, {
      discard: true,
    }),
    database,
  );
  const definitions = createWorkflows(api, reader);
  const engine = Engine.layer(definitions).pipe(
    Layer.provide(Layer.mock(WorkflowAgents)({})),
    Layer.provide(database),
    Layer.provide(NodeCrypto.layer),
  );
  const boot = <A, E>(use: Effect.Effect<A, E, Workflows.Workflows>) =>
    Effect.andThen(
      TestClock.setTime(Date.parse(reader.now())),
      Effect.raceFirst(
        Effect.scoped(Effect.provide(use, engine)),
        Effect.forever(TestClock.adjust("1 second")),
      ),
    );
  return { boot };
});
const complete = (run: { status: string }) => run.status === "completed";
const stopped = (run: { status: string }) => run.status === "stopped";
const waiting = (run: { status: string; detail: string | null }) =>
  run.status === "waiting" && run.detail === "review-v1";
const lead = Effect.fnUntraced(function* (wf: Workflows.Workflows["Service"], id: string) {
  const row = (yield* wf.stored(`${PREFIX}lead/${id}`)).find(
    (row) => row.key === `${PREFIX}lead/${id}`,
  );
  return yield* Api.Schema.decodeUnknownEffect(S.Lead)(row?.value);
});

it.effect(
  "recovers a partial scan across restart and reserves one person across handles and lanes",
  () =>
    Effect.gen(function* () {
      const first = post();
      const second = post("1002", { handle: "renamed_owner" });
      const excluded = post("1003", {
        authorId: "700",
        handle: "excluded_owner",
        rootAuthorId: "999",
        rootHandle: "changed_root",
      });
      const acrossLane = post("1004", {
        handle: "latest_owner",
        lane: "mentions",
        text: "Frame Control: how can I install an APK?",
      });
      const all = [first, second, excluded, acrossLane];
      let repaired = false;
      const calls: Array<string | null> = [];
      const reader: Reader = {
        ...readerOf(all),
        page: async (lane, _query, cursor) => {
          if (lane === "mentions") return { posts: [acrossLane], nextToken: null };
          calls.push(cursor.nextToken);
          if (cursor.nextToken === null) return { posts: [first], nextToken: "second" };
          if (!repaired) throw new Error("network lost");
          return { posts: [second, excluded], nextToken: null };
        },
      };
      const { boot } = yield* harness(reader);
      const scanId = yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          const scan = yield* wf.start(
            "frame-x-scan",
            { lane: "outreach" },
            { idempotencyKey: "day-1" },
          );
          yield* wf.waitFor(scan.runId, (run) => run.status === "paused");
          assert.equal((yield* lead(wf, first.id)).status, "discovered");
          const cursor = yield* Api.Schema.decodeUnknownEffect(S.Cursor)(
            (yield* wf.stored(`${PREFIX}cursor/outreach/`))[0]?.value,
          );
          assert.equal(cursor.nextToken, "second");
          assert.isNull(cursor.sinceId);
          return scan.runId;
        }),
      );
      repaired = true;
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          yield* wf.resume(scanId);
          yield* wf.waitFor(scanId, complete);
          for (const item of [first, second, excluded]) {
            const run = yield* wf.start(
              "frame-x-lead",
              { id: item.id },
              { idempotencyKey: `42151893/${item.id}/${item.lane}` },
            );
            yield* wf.waitFor(run.runId, (run) => waiting(run) || stopped(run));
          }
          assert.equal((yield* wf.questions).length, 1);
          assert.equal((yield* lead(wf, excluded.id)).reason, "excluded thread root");
          const again = yield* wf.start(
            "frame-x-scan",
            { lane: "mentions" },
            { idempotencyKey: "day-2" },
          );
          yield* wf.waitFor(again.runId, complete);
          const run = yield* wf.start(
            "frame-x-lead",
            { id: acrossLane.id },
            { idempotencyKey: `42151893/${acrossLane.id}/${acrossLane.lane}` },
          );
          yield* wf.waitFor(run.runId, stopped);
          assert.equal((yield* wf.questions).length, 1);
          assert.equal((yield* lead(wf, acrossLane.id)).status, "skipped");
        }),
      );
      assert.deepStrictEqual(calls, [null, "second", "second"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("discards imported approval and keeps review durable without a posting transition", () =>
  Effect.gen(function* () {
    const original = post("2001");
    const { boot } = yield* harness(readerOf([original]));
    const runId = yield* boot(
      Effect.gen(function* () {
        const wf = yield* Workflows.Workflows;
        const imported = yield* wf.start(
          "frame-x-import",
          {
            source: "old chat",
            contacts: [],
            seenPostIds: ["9000"],
            leads: [
              {
                post: original,
                text: "It reconnects and types from your PC keyboard!",
                status: "approved",
              },
            ],
          },
          { idempotencyKey: "import-1" },
        );
        yield* wf.waitFor(imported.runId, complete);
        assert.equal((yield* lead(wf, original.id)).status, "imported");
        assert.equal((yield* wf.questions).length, 0);
        const review = yield* wf.start(
          "frame-x-lead",
          { id: original.id, recheck: true },
          { idempotencyKey: "recheck-import" },
        );
        yield* wf.waitFor(review.runId, waiting);
        assert.notInclude((yield* lead(wf, original.id)).draft!.text, "reconnect");
        return review.runId;
      }),
    );
    yield* boot(
      Effect.gen(function* () {
        const wf = yield* Workflows.Workflows;
        assert.equal((yield* wf.questions).length, 1);
        const invalid = yield* wf
          .signal({ runId, wait: "review-v1" }, { choice: "approve" }, { id: "old-approval" })
          .pipe(Effect.flip);
        assert.isString(invalid.message);
        yield* wf.answer(runId, "review-v1", { choice: "Keep draft (no posting)" });
        yield* wf.waitFor(runId, complete);
        const result = yield* lead(wf, original.id);
        assert.equal(result.status, "reviewed");
        assert.equal(result.importedStatus, "approved");
        assert.include(result.reason, "grants no permission");
        assert.isFalse(
          (yield* wf.stored(PREFIX)).some((row) => /approval|posted|send-intent/u.test(row.key)),
        );
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("blocks incomplete history, missing roots and earlier imported contacts", () =>
  Effect.gen(function* () {
    const posts = [
      post("3001"),
      post("3002", { authorId: "502", handle: "other" }),
      post("3003", { authorId: "503", handle: "missing_root", rootAuthorId: null }),
    ];
    const reader = readerOf(posts);
    reader.history = async (post) => ({ complete: post.id !== "3002", replied: false });
    const { boot } = yield* harness(reader);
    yield* boot(
      Effect.gen(function* () {
        const wf = yield* Workflows.Workflows;
        const imported = yield* wf.start(
          "frame-x-import",
          {
            source: "Alex replies",
            contacts: [
              {
                id: "501",
                handle: "old_handle",
                reason: "Alex previously replied on another topic",
                source: "with_replies",
              },
            ],
            leads: [],
            seenPostIds: [],
          },
          { idempotencyKey: "history" },
        );
        yield* wf.waitFor(imported.runId, complete);
        const scan = yield* wf.start(
          "frame-x-scan",
          { lane: "outreach" },
          { idempotencyKey: "blocked" },
        );
        yield* wf.waitFor(scan.runId, complete);
        for (const item of posts) {
          const review = yield* wf.start(
            "frame-x-lead",
            { id: item.id },
            { idempotencyKey: `42151893/${item.id}/${item.lane}` },
          );
          yield* wf.waitFor(review.runId, stopped);
        }
        assert.equal((yield* wf.questions).length, 0);
        assert.equal((yield* lead(wf, "3001")).status, "skipped");
        assert.equal((yield* lead(wf, "3002")).reason, "reply-history coverage incomplete");
        assert.equal((yield* lead(wf, "3003")).reason, "thread root unresolved");
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("admits only reviewed evidence and refuses unsupported English and Japanese claims", () => {
  const english = draftFor(post(), source);
  assert.isNotString(english);
  const japanese = draftFor(
    post("4010", { text: "Steam Frameを買った。APKを入れる方法は？", language: "ja" }),
    source,
  );
  assert.isNotString(japanese);
  if (typeof japanese !== "string") assert.equal(japanese.language, "ja");
  for (const text of [
    "My Steam Frame: can it reconnect?",
    "Steam Frameを買った。PCのキーボードで入力したい",
    "My Steam Frame: Windows PC-in-headset?",
  ]) {
    assert.isString(draftFor(post("4020", { text }), source));
  }
  assert.equal(
    draftFor(post(), { ...source, site: "APK installs are not verified" }),
    "feature evidence missing from website",
  );
  assert.equal(
    draftFor(post(), { ...source, releaseTag: "v0.4.99" }),
    "feature catalogue needs review for this release",
  );
  assert.equal(
    exclusion(post("5000", { rootAuthorId: "999", rootHandle: "renamed" }), ["999"], NOW),
    "excluded thread root",
  );
});

it("reads only GET endpoints and rejects incomplete, unavailable or unpublished evidence", async () => {
  const calls: Array<{ url: string; method: string | undefined }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, method: init?.method });
    if (url.includes("/releases/latest"))
      return Response.json({ draft: true, prerelease: false, published_at: null });
    if (url === "https://framecontrol.fun/") return new Response("<p>Published feature</p>");
    if (url === "https://api.x.com/2/users/42151893")
      return Response.json({ data: { id: "42151893", username: "alexpsouthwell" } });
    if (url.includes("/search/all")) return Response.json({ meta: { result_count: 0 } });
    return Response.json({ errors: [{ detail: "unavailable" }], meta: { result_count: 0 } });
  };
  const reader = createReader("test-read-token", fetcher);
  assert.deepStrictEqual(await reader.history(post()), { complete: true, replied: false });
  await expect(
    reader.page("mentions", "mentions", {
      sinceId: null,
      nextToken: null,
      newestId: null,
      startedAt: null,
      coveredThrough: null,
      windowEnd: null,
    }),
  ).rejects.toThrow("coverage is incomplete");
  await expect(reader.sources()).rejects.toThrow("not published stable evidence");
  assert.isTrue(calls.every((call) => call.method === "GET"));
  const count = calls.length;
  await expect(createReader("", fetcher).history(post())).rejects.toThrow("missing");
  assert.equal(calls.length, count);
});

it.effect("loads the copied portable bundle through T3's real definition loader", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "frame-x-loader-" });
    yield* fs.makeDirectory(`${directory}/frame-x`);
    const files = [
      ["frame-x.ts", new URL("../../workflow-bundles/frame-x.ts", import.meta.url)],
      ["frame-x/domain.ts", new URL("../../workflow-bundles/frame-x/domain.ts", import.meta.url)],
      ["frame-x/reader.ts", new URL("../../workflow-bundles/frame-x/reader.ts", import.meta.url)],
      [
        "frame-x/workflow.ts",
        new URL("../../workflow-bundles/frame-x/workflow.ts", import.meta.url),
      ],
    ] as const;
    for (const [name, from] of files) {
      yield* fs.writeFileString(
        `${directory}/${name}`,
        yield* fs.readFileString(NodeURL.fileURLToPath(from)),
      );
    }
    const definitions = yield* Runtime.loadDefinitions(`${directory}/frame-x.ts`, 98001);
    assert.deepStrictEqual(definitions.map((definition) => definition.name).sort(), [
      "frame-x-import",
      "frame-x-lead",
      "frame-x-scan",
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("exports Scout read-only and refuses an unrecognized old seen-window format", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "frame-x-import-" });
    const path = `${directory}/scout.sqlite`;
    yield* Effect.sync(() => {
      const db = new NodeSqlite.DatabaseSync(path);
      try {
        db.exec(`CREATE TABLE posts (id TEXT, author TEXT, author_id TEXT, text TEXT, status TEXT, draft TEXT);
        CREATE TABLE contacted (author TEXT); CREATE TABLE reserved (key TEXT);
        INSERT INTO posts VALUES ('7001', 'old_owner', '701', 'APK?', 'sending', 'old text');
        INSERT INTO contacted VALUES ('earlier_owner');
        INSERT INTO reserved VALUES ('id:702'), ('h:another_owner');`);
      } finally {
        db.close();
      }
    });
    const before = yield* fs.readFile(path);
    const imported = yield* Effect.sync(() => readScout(path));
    assert.equal(imported.leads[0]?.status, "sending");
    assert.equal(imported.contacts.length, 4);
    assert.deepStrictEqual(yield* fs.readFile(path), before);
    const seen = `${directory}/seen.json`;
    yield* fs.writeFileString(seen, JSON.stringify({ seen_post_ids: ["7001"] }));
    assert.deepStrictEqual(readSeenWindow(seen).seenPostIds, ["7001"]);
    yield* fs.writeFileString(seen, JSON.stringify({ seen: ["7001"] }));
    assert.throws(() => readSeenWindow(seen), "normalize");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("journals Alex's replies by recipient ID and does not offer them again", () =>
  Effect.gen(function* () {
    const original = post("8001", { handle: "new_handle" });
    const reader: Reader = {
      ...readerOf([original]),
      contactPage: async () => ({
        replies: [{ postId: "8200", targetId: "501" }],
        newestId: "8200",
        nextToken: null,
      }),
    };
    const { boot } = yield* harness(reader);
    yield* boot(
      Effect.gen(function* () {
        const wf = yield* Workflows.Workflows;
        const scan = yield* wf.start(
          "frame-x-scan",
          { lane: "outreach" },
          { idempotencyKey: "timeline" },
        );
        yield* wf.waitFor(scan.runId, complete);
        const review = yield* wf.start(
          "frame-x-lead",
          { id: original.id },
          { idempotencyKey: `42151893/${original.id}/${original.lane}` },
        );
        yield* wf.waitFor(review.runId, stopped);
        assert.equal((yield* wf.questions).length, 0);
        assert.equal((yield* wf.stored(`${PREFIX}reply/8200`))[0]?.value, "501");
        assert.include((yield* lead(wf, original.id)).reason, "with_replies");
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("does not preserve a keep decision when contact history changes during review", () =>
  Effect.gen(function* () {
    const original = post("9001");
    const { boot } = yield* harness(readerOf([original]));
    yield* boot(
      Effect.gen(function* () {
        const wf = yield* Workflows.Workflows;
        const initial = yield* wf.start(
          "frame-x-import",
          {
            source: "queue",
            contacts: [],
            seenPostIds: [],
            leads: [{ post: original, text: null, status: "draft" }],
          },
          { idempotencyKey: "queue" },
        );
        yield* wf.waitFor(initial.runId, complete);
        const review = yield* wf.start(
          "frame-x-lead",
          { id: original.id, recheck: true },
          { idempotencyKey: "open" },
        );
        yield* wf.waitFor(review.runId, waiting);
        const contact = yield* wf.start(
          "frame-x-import",
          {
            source: "new reply",
            contacts: [{ id: "501", handle: null, reason: "Alex replied", source: "timeline" }],
            seenPostIds: [],
            leads: [],
          },
          { idempotencyKey: "contact" },
        );
        yield* wf.waitFor(contact.runId, complete);
        yield* wf.answer(review.runId, "review-v1", { choice: "Keep draft (no posting)" });
        yield* wf.waitFor(review.runId, complete);
        assert.equal((yield* lead(wf, original.id)).status, "skipped");
        const again = yield* wf.start(
          "frame-x-lead",
          { id: original.id },
          { idempotencyKey: "reoffer" },
        );
        yield* wf.waitFor(again.runId, stopped);
        assert.equal((yield* lead(wf, original.id)).status, "skipped");
        assert.equal((yield* wf.questions).length, 0);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("reads reply recipients and pagination without treating recent history as archive evidence", async () => {
  const calls: URL[] = [];
  const reader = createReader("read-token", async (input) => {
    const url = new URL(String(input));
    calls.push(url);
    if (url.pathname === "/2/users/42151893")
      return Response.json({ data: { id: "42151893", username: "alexpsouthwell" } });
    if (url.pathname.endsWith("/search/all"))
      return new Response("", { status: 429, headers: { "x-rate-limit-reset": "1900000000" } });
    return Response.json({
      data: [{ id: "123", in_reply_to_user_id: "501" }, { id: "124" }],
      meta: { result_count: 2, next_token: "older" },
    });
  });
  const page = await reader.contactPage({
    sinceId: "100",
    nextToken: "continue",
    newestId: null,
    startedAt: null,
    coveredThrough: null,
    windowEnd: null,
  });
  assert.deepStrictEqual(page, {
    replies: [{ postId: "123", targetId: "501" }],
    newestId: "124",
    nextToken: "older",
  });
  assert.equal(calls[0]?.searchParams.get("since_id"), "100");
  assert.equal(calls[0]?.searchParams.get("pagination_token"), "continue");
  assert.equal(calls[0]?.searchParams.get("exclude"), "retweets");
  await expect(reader.history(post())).rejects.toThrow("429); rate reset 1900000000");
});

it("withholds opposite operations, reverse clipboard direction and ambiguous requests", () => {
  for (const text of [
    "My Steam Frame: how can I uninstall an APK?",
    "Steam Frameを買った。APKをアンインストールする方法は？",
    "My Steam Frame: how can I paste from the headset to my PC?",
    "Steam Frameを買った。ヘッドセットからPCにクリップボードを送る方法は？",
    "My Steam Frame: how can I replace the battery?",
    "My Steam Frame: how can I take screenshots?",
    "My Steam Frame: how can I send files from the headset to my PC?",
    "My Steam Frame: can I use clipboard?",
  ])
    assert.isString(
      draftFor(
        post("9100", { text, language: /[\u3040-\u30ff]/u.test(text) ? "ja" : "en" }),
        source,
      ),
      text,
    );
  for (const text of [
    "My Steam Frame: how can I send my PC clipboard to the headset?",
    "Steam Frameを買った。PCのクリップボードをヘッドセットに送る方法は？",
  ])
    assert.isNotString(
      draftFor(
        post("9101", { text, language: /[\u3040-\u30ff]/u.test(text) ? "ja" : "en" }),
        source,
      ),
      text,
    );
});

it("checks the archive from X's beginning rather than its default recent window", async () => {
  const reader = createReader("read-token", async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/2/users/42151893")
      return Response.json({ data: { id: "42151893", username: "alex_renamed" } });
    assert.equal(url.pathname, "/2/tweets/search/all");
    assert.match(url.searchParams.get("query") ?? "", /^from:alex_renamed /);
    assert.equal(url.searchParams.get("start_time"), "2006-03-21T00:00:00Z");
    return Response.json({
      data: [{ id: "100", created_at: "2013-01-01T00:00:00Z" }],
      meta: { result_count: 1 },
    });
  });
  assert.deepStrictEqual(await reader.history(post()), { complete: true, replied: true });
});

it.effect(
  "replays page commit receipts after a crash before either step result was journaled",
  () =>
    Effect.gen(function* () {
      let historyReads = 0;
      let pageReads = 0;
      const pending = new Set(["/history/0", "/stream/0/0"]);
      const api: typeof Api = {
        ...Api,
        store: {
          ...Api.store,
          transaction: (effect) =>
            Api.store.transaction(effect).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  const receipts = yield* Api.store
                    .entries(`${PREFIX}commit/`, Api.Schema.Unknown)
                    .pipe(Effect.orDie);
                  const crash = [...pending].find((suffix) =>
                    receipts.some((receipt) => receipt.key.endsWith(suffix)),
                  );
                  if (crash !== undefined) {
                    pending.delete(crash);
                    return yield* Effect.die(
                      new Error("crash after SQL commit, before activity result"),
                    );
                  }
                }),
              ),
            ),
        },
      };
      const original = post("9201");
      const reader: Reader = {
        ...readerOf([original]),
        contactPage: async () => {
          historyReads++;
          return {
            replies: [{ postId: "9202", targetId: "700" }],
            newestId: "9202",
            nextToken: null,
          };
        },
        page: async () => {
          pageReads++;
          return { posts: [original], nextToken: null };
        },
      };
      const { boot } = yield* harness(reader, api);
      const runId = yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          const run = yield* wf.start(
            "frame-x-scan",
            { lane: "outreach" },
            { idempotencyKey: "commit-boundary" },
          );
          yield* wf.waitFor(run.runId, (run) => run.status === "paused");
          assert.equal((yield* wf.stored(`${PREFIX}reply/9202`))[0]?.value, "700");
          return run.runId;
        }),
      );
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          yield* wf.resume(runId);
          yield* wf.waitFor(runId, (run) => run.status === "paused");
          assert.equal((yield* lead(wf, original.id)).status, "discovered");
        }),
      );
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          yield* wf.resume(runId);
          yield* wf.waitFor(runId, complete);
          const child = yield* wf.start(
            "frame-x-lead",
            { id: original.id },
            { idempotencyKey: `42151893/${original.id}/outreach` },
          );
          yield* wf.waitFor(child.runId, waiting);
          assert.equal((yield* wf.questions).length, 1);
        }),
      );
      assert.equal(historyReads, 1);
      assert.equal(pageReads, 1);
      assert.equal(pending.size, 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "merges newly evidenced IDs from repeat imports without overwriting historical drafts",
  () =>
    Effect.gen(function* () {
      const old = post("9301", { authorId: null });
      const renamed = post("9302", { handle: "renamed_owner" });
      const { boot } = yield* harness(readerOf([renamed]));
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          for (const [index, authorId] of [null, "501"].entries()) {
            const run = yield* wf.start(
              "frame-x-import",
              {
                source: "legacy",
                contacts: [],
                seenPostIds: [],
                leads: [
                  {
                    post: { ...old, authorId },
                    text: index === 0 ? "original" : "new text",
                    status: "approved",
                  },
                ],
              },
              { idempotencyKey: `enrich-${index}` },
            );
            yield* wf.waitFor(run.runId, complete);
          }
          assert.equal((yield* lead(wf, old.id)).importedText, "original");
          const scan = yield* wf.start(
            "frame-x-scan",
            { lane: "outreach" },
            { idempotencyKey: "after-rename" },
          );
          yield* wf.waitFor(scan.runId, complete);
          const child = yield* wf.start(
            "frame-x-lead",
            { id: renamed.id },
            { idempotencyKey: `42151893/${renamed.id}/outreach` },
          );
          yield* wf.waitFor(child.runId, stopped);
          assert.equal((yield* lead(wf, renamed.id)).status, "skipped");
          assert.equal((yield* wf.questions).length, 0);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("exports one consistent Scout snapshot while its sender records a contact", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "frame-x-snapshot-" });
    yield* Effect.sync(() => {
      const path = `${directory}/scout.sqlite`;
      const writer = new NodeSqlite.DatabaseSync(path);
      writer.exec(`PRAGMA journal_mode=WAL; CREATE TABLE posts (id TEXT, author TEXT, status TEXT);
      CREATE TABLE contacted (author TEXT); CREATE TABLE reserved (key TEXT);
      INSERT INTO posts VALUES ('9401', 'owner', 'pending');`);
      const prepare = NodeSqlite.DatabaseSync.prototype.prepare;
      let raced = false;
      const spy = vi
        .spyOn(NodeSqlite.DatabaseSync.prototype, "prepare")
        .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql: string) {
          if (sql === "SELECT author FROM contacted") {
            raced = true;
            writer.exec("INSERT INTO contacted VALUES ('new_contact')");
          }
          return prepare.call(this, sql);
        });
      try {
        const snapshot = readScout(path);
        assert.isTrue(raced);
        assert.equal(snapshot.leads.length, 1);
        assert.equal(snapshot.contacts.length, 0);
        assert.equal(writer.prepare("SELECT count(*) AS count FROM contacted").get()?.count, 1);
      } finally {
        spy.mockRestore();
        writer.close();
      }
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("finds a late-indexed lower ID on an overlapping scan", () =>
  Effect.gen(function* () {
    const first = post("9502");
    const late = post("9501", { authorId: "502", handle: "late_owner" });
    let pages = 0;
    const requests: URL[] = [];
    const network = createReader("fake-read-token", async (input) => {
      const url = new URL(String(input));
      requests.push(url);
      const item = pages++ === 0 ? first : late;
      return Response.json({
        data: [
          {
            id: item.id,
            author_id: item.authorId,
            conversation_id: item.id,
            text: item.text,
            created_at: item.createdAt,
            lang: item.language,
          },
        ],
        includes: { users: [{ id: item.authorId, username: item.handle }] },
        meta: { result_count: 1 },
      });
    });
    const reader: Reader = { ...readerOf([first, late]), page: network.page };
    const { boot } = yield* harness(reader);
    yield* boot(
      Effect.gen(function* () {
        const wf = yield* Workflows.Workflows;
        for (const key of ["first", "late-index"]) {
          const run = yield* wf.start(
            "frame-x-scan",
            { lane: "outreach" },
            { idempotencyKey: key },
          );
          yield* wf.waitFor(run.runId, complete);
        }
        assert.equal((yield* lead(wf, late.id)).post.id, late.id);
        const cursor = yield* Api.Schema.decodeUnknownEffect(S.Cursor)(
          (yield* wf.stored(`${PREFIX}cursor/outreach/`))[0]?.value,
        );
        assert.equal(cursor.sinceId, "9502");
      }),
    );
    assert.equal(requests.length, 2);
    for (const url of requests) {
      assert.isFalse(url.searchParams.has("since_id"));
      assert.equal(url.searchParams.get("start_time"), "2026-11-30T00:00:00.000Z");
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("promotes an unoffered outreach match into an incoming Frame Control question", () =>
  Effect.gen(function* () {
    const original = post("9601", { text: "Frame Control: how can I install an APK?" });
    const reader: Reader = {
      ...readerOf([original]),
      page: async (lane) => ({ posts: [{ ...original, lane }], nextToken: null }),
    };
    const { boot } = yield* harness(reader);
    yield* boot(
      Effect.gen(function* () {
        const wf = yield* Workflows.Workflows;
        const outreach = yield* wf.start(
          "frame-x-scan",
          { lane: "outreach" },
          { idempotencyKey: "outreach-first" },
        );
        yield* wf.waitFor(outreach.runId, complete);
        const old = yield* wf.start(
          "frame-x-lead",
          { id: original.id },
          { idempotencyKey: `42151893/${original.id}/outreach` },
        );
        yield* wf.waitFor(old.runId, stopped);
        assert.equal((yield* lead(wf, original.id)).reason, "ownership or purchase unclear");
        const incoming = yield* wf.start(
          "frame-x-scan",
          { lane: "mentions" },
          { idempotencyKey: "incoming-later" },
        );
        yield* wf.waitFor(incoming.runId, complete);
        const fresh = yield* wf.start(
          "frame-x-lead",
          { id: original.id },
          { idempotencyKey: `42151893/${original.id}/mentions` },
        );
        yield* wf.waitFor(fresh.runId, waiting);
        assert.equal((yield* lead(wf, original.id)).post.lane, "mentions");
        assert.equal((yield* wf.questions).length, 1);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("remembers the stable identity learned from a live handle-only exclusion", () =>
  Effect.gen(function* () {
    const first = post("9701", { text: "My Steam Frame: how can I uninstall an APK?" });
    const renamed = post("9702", { handle: "new_owner_name" });
    let pass = 0;
    const reader: Reader = {
      ...readerOf([first, renamed]),
      page: async () => ({ posts: [pass++ === 0 ? first : renamed], nextToken: null }),
    };
    const { boot } = yield* harness(reader);
    yield* boot(
      Effect.gen(function* () {
        const wf = yield* Workflows.Workflows;
        const imported = yield* wf.start(
          "frame-x-import",
          {
            source: "old contact",
            contacts: [{ id: null, handle: "owner", reason: "earlier reply", source: "chat" }],
            leads: [],
            seenPostIds: [],
          },
          { idempotencyKey: "handle-only" },
        );
        yield* wf.waitFor(imported.runId, complete);
        for (const item of [first, renamed]) {
          const scan = yield* wf.start(
            "frame-x-scan",
            { lane: "outreach" },
            { idempotencyKey: item.id },
          );
          yield* wf.waitFor(scan.runId, complete);
          const review = yield* wf.start(
            "frame-x-lead",
            { id: item.id },
            { idempotencyKey: `42151893/${item.id}/outreach` },
          );
          yield* wf.waitFor(review.runId, stopped);
          assert.equal((yield* lead(wf, item.id)).status, "skipped");
        }
        assert.equal((yield* wf.questions).length, 0);
        assert.equal((yield* wf.stored(`${PREFIX}person/id/501`)).length, 1);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("parks a late legacy import before an in-flight automatic review can reserve it", () =>
  Effect.gen(function* () {
    for (const seenOnly of [false, true]) {
      const original = post("9801");
      const sourceStarted = Promise.withResolvers<void>();
      const sourceReady = Promise.withResolvers<Sources>();
      let repaired = false;
      const reader: Reader = {
        ...readerOf([original]),
        sources: () => {
          sourceStarted.resolve();
          return sourceReady.promise;
        },
        page: async (_lane, _query, cursor) => {
          if (cursor.nextToken === null) return { posts: [original], nextToken: "second" };
          if (!repaired) throw new Error("pause after discovery");
          return { posts: [], nextToken: null };
        },
      };
      const { boot } = yield* harness(reader);
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          const scan = yield* wf.start(
            "frame-x-scan",
            { lane: "outreach" },
            { idempotencyKey: "park-race" },
          );
          yield* wf.waitFor(scan.runId, (run) => run.status === "paused");
          const automatic = yield* wf.start(
            "frame-x-lead",
            { id: original.id },
            { idempotencyKey: `42151893/${original.id}/outreach` },
          );
          yield* Effect.promise(() => sourceStarted.promise);
          const imported = yield* wf.start(
            "frame-x-import",
            {
              source: seenOnly ? "old seen window" : "old approved queue",
              contacts: [],
              seenPostIds: seenOnly ? [original.id] : [],
              leads: seenOnly ? [] : [{ post: original, text: "legacy text", status: "approved" }],
            },
            { idempotencyKey: "late-import" },
          );
          yield* wf.waitFor(imported.runId, complete);
          sourceReady.resolve(source);
          yield* wf.waitFor(automatic.runId, stopped);
          repaired = true;
          yield* wf.resume(scan.runId);
          yield* wf.waitFor(scan.runId, complete);
          const parked = yield* lead(wf, original.id);
          assert.equal(parked.status, "imported");
          assert.equal(parked.importedText, seenOnly ? null : "legacy text");
          assert.equal(parked.importedStatus, seenOnly ? null : "approved");
          if (seenOnly) {
            const history = yield* wf.start(
              "frame-x-import",
              {
                source: "later Scout history",
                contacts: [],
                seenPostIds: [],
                leads: [{ post: original, text: "legacy text", status: "approved" }],
              },
              { idempotencyKey: "later-history" },
            );
            yield* wf.waitFor(history.runId, complete);
            assert.equal((yield* lead(wf, original.id)).importedText, "legacy text");
            assert.equal((yield* lead(wf, original.id)).importedStatus, "approved");
          }
          assert.equal((yield* wf.questions).length, 0);
          const implicit = yield* wf.start(
            "frame-x-lead",
            { id: original.id },
            { idempotencyKey: "implicit-recheck" },
          );
          yield* wf.waitFor(implicit.runId, stopped);
          assert.equal((yield* wf.questions).length, 0);
          const explicit = yield* wf.start(
            "frame-x-lead",
            { id: original.id, recheck: true },
            { idempotencyKey: "explicit-recheck" },
          );
          yield* wf.waitFor(explicit.runId, waiting);
          assert.equal((yield* wf.questions).length, 1);
          assert.notEqual((yield* lead(wf, original.id)).draft?.text, "legacy text");
        }),
      );
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("records a retention gap and resets an expired continuation on a new scan key", () =>
  Effect.gen(function* () {
    const old = post("9901");
    const fresh = post("9902", {
      createdAt: "2026-12-11T20:00:00.000Z",
      authorId: "502",
      handle: "fresh_owner",
    });
    let now = NOW;
    const reader: Reader = {
      ...readerOf([old, fresh]),
      now: () => now,
      page: async (_lane, _query, cursor) => {
        if (cursor.nextToken !== null) throw new Error("lost access before continuation");
        return now === NOW
          ? { posts: [old], nextToken: "expired-token" }
          : { posts: [fresh], nextToken: null };
      },
    };
    const { boot } = yield* harness(reader);
    yield* boot(
      Effect.gen(function* () {
        const wf = yield* Workflows.Workflows;
        const first = yield* wf.start(
          "frame-x-scan",
          { lane: "outreach" },
          { idempotencyKey: "old-partial" },
        );
        yield* wf.waitFor(first.runId, (run) => run.status === "paused");
        now = "2026-12-12T00:00:00.000Z";
        const reset = yield* wf.start(
          "frame-x-scan",
          { lane: "outreach" },
          { idempotencyKey: "new-after-retention" },
        );
        const completed = yield* wf.waitFor(reset.runId, complete);
        assert.include(completed.tags ?? [], "coverage-gap");
        assert.equal((yield* wf.stored(`${PREFIX}gap/`)).length, 1);
        assert.equal((yield* lead(wf, old.id)).post.id, old.id);
        assert.equal((yield* lead(wf, fresh.id)).post.id, fresh.id);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("requires screenshot direction, positive ownership and an explicitly supported language", () => {
  const evidence = {
    ...source,
    site: `${source.site} Browse the shots you take in the headset and save them straight to your Pictures folder.`,
  };
  for (const item of [
    post("10001", {
      text: "My Steam Frame: how can I copy screenshots from my PC to the headset?",
    }),
    post("10002", {
      text: "Steam Frameを買った。PCからヘッドセットにスクショを転送したい",
      language: "ja",
    }),
    post("10003", { text: "I don’t own a Steam Frame. Can I install an APK?" }),
    post("10004", { text: "I have not bought a Steam Frame. How can I install an APK?" }),
    post("10005", {
      text: "¿Cómo uso Frame Control para hacer un sideload de este APK?",
      language: "es",
      lane: "mentions",
    }),
    post("10006", { language: null }),
    post("10010", { text: "Does anyone own a Steam Frame? Can you install an APK on it?" }),
    post("10011", { text: "My friend bought a Steam Frame; can it install an APK?" }),
    post("10013", { text: "Do I own a Steam Frame? Can it install an APK?" }),
    post("10014", { text: "I wish I bought a Steam Frame; can it install an APK?" }),
    post("10012", {
      text: "Steam Frameを購入したいです。APKをインストールできますか？",
      language: "ja",
    }),
    post("10009", {
      text: "Steam Frameを購入する予定です。APKをインストールできますか？",
      language: "ja",
    }),
  ])
    assert.isString(draftFor(item, evidence), item.text);
  for (const text of [
    "I bought a Steam Frame. How can I browse screenshots?",
    "My Steam Frame: how can I browse screenshots?",
    "My Steam Frame: how can I copy headset screenshots to my PC?",
  ]) {
    assert.isNotString(draftFor(post("10007", { text }), evidence), text);
  }
});

it("blocks same-tag source edits and refuses an expired API request before HTTP", async () => {
  const release = "Hardware smoke: unverified. APK installation is disabled in this version.";
  const hash = Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(release)),
  ).toString("hex");
  assert.equal(
    draftFor(post(), { ...source, release, releaseHash: hash }),
    "release notes changed; catalogue review required",
  );
  assert.equal(
    draftFor(post(), { ...source, siteHash: "changed" }),
    "website changed; catalogue review required",
  );
  let requested = false;
  const reader = createReader("test-token", async () => {
    requested = true;
    return Response.json({});
  });
  await expect(
    reader.page("outreach", "query", {
      sinceId: null,
      nextToken: "old-token",
      newestId: null,
      startedAt: "2020-01-01T00:00:00Z",
      coveredThrough: null,
      windowEnd: null,
    }),
  ).rejects.toThrow("continuation expired");
  assert.isFalse(requested);
  assert.equal(draftFor(post("10008", { language: "fr" }), source), "language needs manual review");
});

it.effect(
  "applies a late handle exclusion to an identity observed before any exclusion existed",
  () =>
    Effect.gen(function* () {
      const old = post("11001", { text: "My Steam Frame: how can I uninstall an APK?" });
      const renamed = post("11002", { handle: "new_owner_name" });
      let pass = 0;
      const reader: Reader = {
        ...readerOf([old, renamed]),
        page: async () => ({ posts: [pass++ === 0 ? old : renamed], nextToken: null }),
      };
      const { boot } = yield* harness(reader);
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          const first = yield* wf.start(
            "frame-x-scan",
            { lane: "outreach" },
            { idempotencyKey: "observe-first" },
          );
          yield* wf.waitFor(first.runId, complete);
          const oldReview = yield* wf.start(
            "frame-x-lead",
            { id: old.id },
            { idempotencyKey: `42151893/${old.id}/outreach` },
          );
          yield* wf.waitFor(oldReview.runId, stopped);
          assert.equal((yield* lead(wf, old.id)).status, "blocked");
          const exclusion = yield* wf.start(
            "frame-x-import",
            {
              source: "late manual exclusion",
              contacts: [{ id: null, handle: "owner", reason: "earlier batch", source: "chat" }],
              leads: [],
              seenPostIds: [],
            },
            { idempotencyKey: "late-handle" },
          );
          yield* wf.waitFor(exclusion.runId, complete);
          const second = yield* wf.start(
            "frame-x-scan",
            { lane: "outreach" },
            { idempotencyKey: "renamed-later" },
          );
          yield* wf.waitFor(second.runId, complete);
          const newReview = yield* wf.start(
            "frame-x-lead",
            { id: renamed.id },
            { idempotencyKey: `42151893/${renamed.id}/outreach` },
          );
          yield* wf.waitFor(newReview.runId, stopped);
          assert.equal((yield* lead(wf, renamed.id)).status, "skipped");
          assert.equal((yield* wf.questions).length, 0);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("recovers reservation and outcome commits without losing review dispositions", () =>
  Effect.gen(function* () {
    for (const scenario of [
      "timely-reviewed",
      "timely-skipped",
      "contact",
      "reviewed",
      "skipped",
      "expired",
      "seen",
    ] as const) {
      const original = post("11101");
      let now = NOW;
      let crash = true;
      let outcomeArmed = false;
      const api: typeof Api = {
        ...Api,
        store: {
          ...Api.store,
          transaction: (effect) =>
            Effect.gen(function* () {
              if (crash && outcomeArmed && scenario.startsWith("timely-")) {
                crash = false;
                return yield* Effect.die(new Error("crash after answer, before outcome SQL"));
              }
              return yield* Api.store.transaction(effect).pipe(
                Effect.tap(() =>
                  Effect.gen(function* () {
                    const rows = yield* Api.store
                      .entries(`${PREFIX}lead/`, S.Lead)
                      .pipe(Effect.orDie);
                    const faultStatus =
                      scenario === "expired" || scenario === "seen" || scenario === "contact"
                        ? "awaiting_review"
                        : scenario;
                    if (crash && rows.some((row) => row.value.status === faultStatus)) {
                      crash = false;
                      return yield* Effect.die(new Error("crash after SQL, before journal"));
                    }
                  }),
                ),
              );
            }),
        },
      };
      const reader: Reader = { ...readerOf([original]), now: () => now };
      const { boot } = yield* harness(reader, api);
      const runId = yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          const scan = yield* wf.start(
            "frame-x-scan",
            { lane: "outreach" },
            { idempotencyKey: "scan" },
          );
          yield* wf.waitFor(scan.runId, complete);
          const run = yield* wf.start(
            "frame-x-lead",
            { id: original.id },
            {
              idempotencyKey: `42151893/${original.id}/outreach`,
            },
          );
          if (scenario.includes("reviewed") || scenario.includes("skipped")) {
            yield* wf.waitFor(run.runId, waiting);
            outcomeArmed = true;
            yield* wf.answer(run.runId, "review-v1", {
              choice: scenario.includes("reviewed") ? "Keep draft (no posting)" : "Skip",
            });
          }
          yield* wf.waitFor(run.runId, (run) => run.status === "paused");
          assert.equal((yield* lead(wf, original.id)).expiresAt, "2026-12-04T00:00:00.000Z");
          assert.equal((yield* wf.questions).length, 0);
          if (scenario === "seen") {
            const seen = yield* wf.start(
              "frame-x-import",
              {
                source: "late seen history",
                contacts: [],
                leads: [],
                seenPostIds: [original.id],
              },
              { idempotencyKey: "late-seen" },
            );
            yield* wf.waitFor(seen.runId, complete);
          }
          if (scenario === "contact") {
            const contact = yield* wf.start(
              "frame-x-import",
              {
                source: "new contact",
                contacts: [
                  {
                    id: original.authorId,
                    handle: null,
                    reason: "Alex replied",
                    source: "timeline",
                  },
                ],
                leads: [],
                seenPostIds: [],
              },
              { idempotencyKey: "late-contact" },
            );
            yield* wf.waitFor(contact.runId, complete);
          }
          return run.runId;
        }),
      );
      now = scenario === "contact" ? "2026-12-03T01:00:00.000Z" : "2026-12-05T00:00:00.000Z";
      yield* boot(
        Effect.gen(function* () {
          const wf = yield* Workflows.Workflows;
          assert.equal((yield* wf.get(runId)).run.status, "paused");
          yield* wf.resume(runId);
          yield* wf.waitFor(
            runId,
            (run) => stopped(run) || complete(run) || (scenario === "contact" && waiting(run)),
          );
          assert.equal(
            (yield* lead(wf, original.id)).status,
            scenario === "seen" || scenario === "contact"
              ? "skipped"
              : scenario.replace("timely-", ""),
          );
          assert.equal((yield* lead(wf, original.id)).expiresAt, "2026-12-04T00:00:00.000Z");
          assert.equal((yield* wf.questions).length, 0);
        }),
      );
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reports uncovered downtime even after the previous scan completed", () =>
  Effect.gen(function* () {
    let now = NOW;
    let repaired = false;
    const reader: Reader = {
      ...readerOf([]),
      now: () => now,
      page: async (_lane, _query, cursor) => {
        if (cursor.nextToken === null && now === NOW) return { posts: [], nextToken: "older" };
        if (!repaired) throw new Error("pause older continuation");
        return { posts: [], nextToken: null };
      },
    };
    const { boot } = yield* harness(reader);
    yield* boot(
      Effect.gen(function* () {
        const wf = yield* Workflows.Workflows;
        const first = yield* wf.start(
          "frame-x-scan",
          { lane: "outreach" },
          { idempotencyKey: "success-before-downtime" },
        );
        yield* wf.waitFor(first.runId, (run) => run.status === "paused");
        now = "2026-12-05T00:00:00.000Z";
        repaired = true;
        yield* wf.resume(first.runId);
        yield* wf.waitFor(first.runId, complete);
        now = "2026-12-08T00:00:00.000Z";
        const second = yield* wf.start(
          "frame-x-scan",
          { lane: "outreach" },
          { idempotencyKey: "success-after-downtime" },
        );
        const result = yield* wf.waitFor(second.runId, complete);
        assert.include(result.tags ?? [], "coverage-gap");
        const gaps = yield* wf.stored(`${PREFIX}gap/`);
        assert.equal(gaps.length, 1);
        const gap = yield* Api.Schema.decodeUnknownEffect(
          Api.Schema.Struct({ from: Api.Schema.String, to: Api.Schema.String }),
        )(gaps[0]?.value);
        assert.equal(gap.from, NOW);
        assert.equal(gap.to, "2026-12-05T00:00:00.000Z");
        const cursor = yield* Api.Schema.decodeUnknownEffect(S.Cursor)(
          (yield* wf.stored(`${PREFIX}cursor/outreach/`))[0]?.value,
        );
        assert.equal(cursor.coveredThrough, now);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses a journaled stale first page after a newer empty scan completes", () =>
  Effect.gen(function* () {
    let crash = true;
    let now = NOW;
    let reads = 0;
    const api: typeof Api = {
      ...Api,
      store: {
        ...Api.store,
        transaction: (effect) =>
          Effect.gen(function* () {
            const receipts = yield* Api.store
              .entries(`${PREFIX}commit/`, Api.Schema.Unknown)
              .pipe(Effect.orDie);
            if (crash && receipts.some((row) => row.key.endsWith("/window/0"))) {
              crash = false;
              return yield* Effect.die(new Error("crash before page commit"));
            }
            return yield* Api.store.transaction(effect);
          }),
      },
    };
    const reader: Reader = {
      ...readerOf([]),
      now: () => now,
      page: async () => ({ posts: [], nextToken: reads++ === 0 ? "obsolete" : null }),
    };
    const { boot } = yield* harness(reader, api);
    yield* boot(
      Effect.gen(function* () {
        const wf = yield* Workflows.Workflows;
        const old = yield* wf.start(
          "frame-x-scan",
          { lane: "outreach" },
          { idempotencyKey: "old" },
        );
        yield* wf.waitFor(old.runId, (run) => run.status === "paused");
        now = "2026-12-03T01:00:00.000Z";
        const fresh = yield* wf.start(
          "frame-x-scan",
          { lane: "outreach" },
          { idempotencyKey: "fresh" },
        );
        yield* wf.waitFor(fresh.runId, complete);
        const cursor = yield* wf.stored(`${PREFIX}cursor/outreach/`);
        yield* wf.resume(old.runId);
        const resumed = yield* wf.waitFor(
          old.runId,
          (run) => run.status === "paused" || complete(run),
        );
        assert.equal(resumed.status, "paused");
        assert.deepStrictEqual(yield* wf.stored(`${PREFIX}cursor/outreach/`), cursor);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
