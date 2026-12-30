import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePathLayer from "@effect/platform-node/NodePath";
// oxlint-disable effecttsgo/node-builtin-import -- isolated temp dirs and real HTTP server for 416 cancel check.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import type { TeamRelayChatEvent } from "@t3tools/contracts/teamRelayChat";

import {
  ALICE_KEY,
  makeFakeRelay,
  memorySecrets,
  NOW,
  RELAY_URL,
  type FakeRelay,
} from "../../../testkit/TeamRelayFakeRelay.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { channelPinsTags, KIND, signEvent } from "../nostr.ts";
import * as TeamRelay from "../TeamRelay.ts";
import * as TeamRelayChat from "../TeamRelayChat.ts";
import * as PingFiles from "./PingFiles.ts";
import { issuePingDownloadUrl, layerPingFileDownloadRoute } from "./PingFilesHttp.ts";

const openFilesWithConfig = (fake: FakeRelay, filesEnabled: boolean, baseDir: string) => {
  const files = new Map<string, Uint8Array>([["team-relay-nostr-key", ALICE_KEY]]);
  const secrets = memorySecrets(files);
  const configLayer = ServerConfig.ServerConfig.layerTest(baseDir, baseDir).pipe(
    Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePathLayer.layer)),
  );
  const base = Layer.mergeAll(
    fake.http,
    fake.socket,
    NodeFileSystem.layer,
    NodePathLayer.layer,
    configLayer,
    ServerSettings.ServerSettingsService.layerTest({
      teamRelayUrl: RELAY_URL,
      pingFeatures: { files: filesEnabled },
    }),
    secrets,
    AssetSigner.layer.pipe(Layer.provide(Layer.mergeAll(secrets, NodeCrypto.layerMac))),
  );
  return PingFiles.layer.pipe(
    Layer.provideMerge(TeamRelayChat.layer),
    Layer.provideMerge(TeamRelay.layer),
    Layer.provideMerge(base),
    Layer.fresh,
    Layer.build,
    Effect.map((context) => ({
      pingFiles: Context.get(context, PingFiles.PingFiles),
      chat: Context.get(context, TeamRelayChat.TeamRelayChat),
      config: Context.get(context, ServerConfig.ServerConfig),
    })),
  );
};

const shaOf = (n: number) => n.toString(16).padStart(64, "0");

describe("PingFiles paging, server-scoped temp cleanup, and 416 cancel", () => {
  it.effect(
    "finds every file across a busy channel and quiet channels when following nextBefore (item 1)",
    () =>
      Effect.gen(function* () {
        const tmp = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ping-paging-1-")),
        );
        try {
          const fake = yield* makeFakeRelay({ checkLevels: true });
          const { chat, pingFiles } = yield* openFilesWithConfig(fake, true, tmp);
          const busy = (yield* chat.act({ _tag: "createChannel", name: "busy", private: false }))
            .groupId!;
          const q1 = (yield* chat.act({ _tag: "createChannel", name: "q1", private: false }))
            .groupId!;
          const q2 = (yield* chat.act({ _tag: "createChannel", name: "q2", private: false }))
            .groupId!;

          // Busy channel: 150 text messages (hits 150-per-group cap) at NOW+200..NOW+349,
          // plus 30 older file messages at NOW+170..NOW+199.
          let seq = 1;
          for (let i = 0; i < 150; i++) {
            fake.events.push(
              signEvent(ALICE_KEY, {
                kind: KIND.chat,
                created_at: NOW + 200 + i,
                tags: [["h", busy]],
                content: `chatter ${i}`,
              }),
            );
          }
          for (let i = 0; i < 30; i++) {
            fake.events.push(
              signEvent(ALICE_KEY, {
                kind: KIND.chat,
                created_at: NOW + 170 + i,
                tags: [
                  ["h", busy],
                  ["imeta", `x ${shaOf(seq++)}`, "m text/plain", "size 10", `name busy-${i}.txt`],
                ],
                content: "",
              }),
            );
          }
          // Two quiet channels: 130 file messages each spanning NOW+10..NOW+268.
          for (const [label, group] of [
            ["q1", q1],
            ["q2", q2],
          ] as const) {
            for (let i = 0; i < 130; i++) {
              fake.events.push(
                signEvent(ALICE_KEY, {
                  kind: KIND.chat,
                  created_at: NOW + 10 + i * 2,
                  tags: [
                    ["h", group],
                    [
                      "imeta",
                      `x ${shaOf(seq++)}`,
                      "m text/plain",
                      "size 10",
                      `name ${label}-${i}.txt`,
                    ],
                  ],
                  content: "",
                }),
              );
            }
          }

          const found = new Map<string, string>();
          let before: number | undefined;
          let scannedCursor:
            | Record<string, { readonly before: number; readonly atEdge: number }>
            | undefined;
          let totalScanned = 0;
          let pages = 0;
          for (;;) {
            const page = yield* pingFiles.listFiles({
              ...(before !== undefined ? { before } : {}),
              ...(scannedCursor !== undefined ? { scannedCursor } : {}),
            });
            pages += 1;
            totalScanned += page.scannedMessages ?? 0;
            for (const file of page.files) {
              found.set(`${file.groupId}:${file.messageId}:${file.sha256}`, file.name);
            }
            if (!page.hasMore || page.nextBefore === undefined) break;
            expect(before === undefined || page.nextBefore < before).toBe(true);
            before = page.nextBefore;
            scannedCursor = (page as { scannedCursor?: typeof scannedCursor }).scannedCursor;
            expect(pages).toBeLessThan(20);
          }

          expect(found.size).toBe(290);
          const busyFound = [...found.values()].filter((name) => name.startsWith("busy-"));
          expect(busyFound).toHaveLength(30);
          // Total kind 9 messages across busy(180) + q1(130) + q2(130) = 440.
          expect(totalScanned).toBe(440);
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(tmp, { recursive: true, force: true }));
        }
      }),
  );

  it.effect(
    "never skips files or links sharing the edge second, and still makes progress on an all-one-second page (item 2)",
    () =>
      Effect.gen(function* () {
        const tmp = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ping-paging-2-")),
        );
        try {
          const fake = yield* makeFakeRelay({ checkLevels: true });
          const { chat, pingFiles } = yield* openFilesWithConfig(fake, true, tmp);

          // Case A: 3 files and 3 links sharing the exact same second at the 500-message scan edge.
          const edgeGroup = (yield* chat.act({
            _tag: "createChannel",
            name: "edge",
            private: false,
          })).groupId!;
          for (let i = 0; i < 499; i++) {
            fake.events.push(
              signEvent(ALICE_KEY, {
                kind: KIND.chat,
                created_at: NOW + 1000 + i,
                tags: [["h", edgeGroup]],
                content: `msg ${i}`,
              }),
            );
          }
          for (let i = 0; i < 3; i++) {
            fake.events.push(
              signEvent(ALICE_KEY, {
                kind: KIND.chat,
                created_at: NOW + 500,
                tags: [
                  ["h", edgeGroup],
                  ["imeta", `x ${shaOf(1000 + i)}`, "m text/plain", "size 5", `name edge-${i}.txt`],
                ],
                content: `see https://edge-${i}.example.com`,
              }),
            );
          }

          const edgeFiles = new Set<string>();
          let edgeFileBefore: number | undefined;
          for (let step = 0; step < 5; step++) {
            const page = yield* pingFiles.listFiles({
              groupId: edgeGroup,
              ...(edgeFileBefore !== undefined ? { before: edgeFileBefore } : {}),
            });
            for (const f of page.files) edgeFiles.add(f.name);
            if (!page.hasMore || page.nextBefore === undefined) break;
            edgeFileBefore = page.nextBefore;
          }
          expect([...edgeFiles].sort()).toEqual(["edge-0.txt", "edge-1.txt", "edge-2.txt"]);

          const edgeLinks = new Set<string>();
          let edgeLinkBefore: number | undefined;
          for (let step = 0; step < 5; step++) {
            const page = yield* pingFiles.listLinks({
              groupId: edgeGroup,
              ...(edgeLinkBefore !== undefined ? { before: edgeLinkBefore } : {}),
            });
            for (const l of page.links) edgeLinks.add(l.url);
            if (!page.hasMore || page.nextBefore === undefined) break;
            edgeLinkBefore = page.nextBefore;
          }
          expect(edgeLinks.size).toBe(3);

          // Case B: a message with 5 attachments sitting right across the 200-file limit.
          const multiGroup = (yield* chat.act({
            _tag: "createChannel",
            name: "multi",
            private: false,
          })).groupId!;
          for (let i = 0; i < 199; i++) {
            fake.events.push(
              signEvent(ALICE_KEY, {
                kind: KIND.chat,
                created_at: NOW + 200 + i,
                tags: [
                  ["h", multiGroup],
                  [
                    "imeta",
                    `x ${shaOf(2000 + i)}`,
                    "m text/plain",
                    "size 5",
                    `name single-${i}.txt`,
                  ],
                ],
                content: "",
              }),
            );
          }
          fake.events.push(
            signEvent(ALICE_KEY, {
              kind: KIND.chat,
              created_at: NOW + 100,
              tags: [
                ["h", multiGroup],
                ...Array.from({ length: 5 }, (_, i) => [
                  "imeta",
                  `x ${shaOf(3000 + i)}`,
                  "m text/plain",
                  "size 5",
                  `name bundle-${i}.txt`,
                ]),
              ],
              content: "",
            }),
          );
          const multiFiles = new Set<string>();
          let multiBefore: number | undefined;
          for (let step = 0; step < 5; step++) {
            const page = yield* pingFiles.listFiles({
              groupId: multiGroup,
              ...(multiBefore !== undefined ? { before: multiBefore } : {}),
            });
            for (const f of page.files) multiFiles.add(f.name);
            if (!page.hasMore || page.nextBefore === undefined) break;
            multiBefore = page.nextBefore;
          }
          expect(multiFiles.size).toBe(204);

          // Case C: all 500 messages in a page share one second, with an older file at NOW+99.
          const sameSecGroup = (yield* chat.act({
            _tag: "createChannel",
            name: "samesec",
            private: false,
          })).groupId!;
          for (let i = 0; i < 500; i++) {
            fake.events.push(
              signEvent(ALICE_KEY, {
                kind: KIND.chat,
                created_at: NOW + 100,
                tags: [["h", sameSecGroup]],
                content: `burst ${i}`,
              }),
            );
          }
          fake.events.push(
            signEvent(ALICE_KEY, {
              kind: KIND.chat,
              created_at: NOW + 99,
              tags: [
                ["h", sameSecGroup],
                ["imeta", `x ${shaOf(4000)}`, "m text/plain", "size 5", "name older.txt"],
              ],
              content: "",
            }),
          );
          const burstFiles = new Set<string>();
          let burstBefore: number | undefined;
          let steps = 0;
          for (;;) {
            const page = yield* pingFiles.listFiles({
              groupId: sameSecGroup,
              ...(burstBefore !== undefined ? { before: burstBefore } : {}),
            });
            steps += 1;
            for (const f of page.files) burstFiles.add(f.name);
            if (!page.hasMore || page.nextBefore === undefined) break;
            expect(burstBefore === undefined || page.nextBefore < burstBefore).toBe(true);
            burstBefore = page.nextBefore;
            expect(steps).toBeLessThan(5);
          }
          expect([...burstFiles]).toEqual(["older.txt"]);
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(tmp, { recursive: true, force: true }));
        }
      }),
  );

  it.effect(
    "cleans only this server's own temp folder on startup and does nothing while the flag is off (item 3)",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ping-cleanup-scope-")),
        );
        const serverADir = NodePath.join(root, "server-a");
        const serverBDir = NodePath.join(root, "server-b");
        const sharedMarker = NodePath.join(
          NodeOS.tmpdir(),
          `ping-upload-other-proc-${NodePath.basename(root)}.part`,
        );
        try {
          // Pre-create userdata/ping-files-tmp (ServerConfig.stateDir) in both servers plus a file in shared os.tmpdir().
          const aTmp = NodePath.join(serverADir, "userdata", "ping-files-tmp");
          const bTmp = NodePath.join(serverBDir, "userdata", "ping-files-tmp");
          yield* Effect.promise(() =>
            Promise.all([
              NodeFSP.mkdir(aTmp, { recursive: true }),
              NodeFSP.mkdir(bTmp, { recursive: true }),
              NodeFSP.writeFile(sharedMarker, "other-server-in-os-tmpdir"),
            ]),
          );
          const aStale = NodePath.join(aTmp, "ping-upload-stale.part");
          const bActive = NodePath.join(bTmp, "ping-upload-active.part");
          yield* Effect.promise(() =>
            Promise.all([NodeFSP.writeFile(aStale, "stale"), NodeFSP.writeFile(bActive, "active")]),
          );

          // Starting Server A with pingFeatures.files OFF must not touch anything.
          const fakeOff = yield* makeFakeRelay({ checkLevels: true });
          yield* openFilesWithConfig(fakeOff, false, serverADir);
          expect(yield* Effect.promise(() => NodeFSP.readdir(aTmp))).toEqual([
            "ping-upload-stale.part",
          ]);
          expect(yield* Effect.promise(() => NodeFSP.readdir(bTmp))).toEqual([
            "ping-upload-active.part",
          ]);
          expect(
            yield* Effect.promise(() =>
              NodeFSP.stat(sharedMarker).then(
                () => true,
                () => false,
              ),
            ),
          ).toBe(true);

          // Starting Server A with pingFeatures.files ON cleans ONLY Server A's folder.
          const fakeOn = yield* makeFakeRelay({ checkLevels: true });
          yield* openFilesWithConfig(fakeOn, true, serverADir);
          expect(yield* Effect.promise(() => NodeFSP.readdir(aTmp))).toEqual([]);
          expect(yield* Effect.promise(() => NodeFSP.readdir(bTmp))).toEqual([
            "ping-upload-active.part",
          ]);
          expect(
            yield* Effect.promise(() =>
              NodeFSP.stat(sharedMarker).then(
                () => true,
                () => false,
              ),
            ),
          ).toBe(true);
        } finally {
          yield* Effect.promise(() =>
            Promise.all([
              NodeFSP.rm(root, { recursive: true, force: true }),
              NodeFSP.rm(sharedMarker, { force: true }),
            ]),
          );
        }
      }),
  );

  it.effect("cancels the upstream Blossom stream immediately when answering 416", () =>
    Effect.gen(function* () {
      const cancelled = yield* Deferred.make<void>();
      const fakeHttp = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            const body = new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.enqueue(new Uint8Array(1024));
              },
              cancel() {
                Deferred.doneUnsafe(cancelled, Exit.void);
              },
            });
            return HttpClientResponse.fromWeb(
              request,
              new Response(body, {
                status: 200,
                headers: {
                  "content-type": "video/mp4",
                  "content-length": "100",
                },
              }),
            );
          }),
        ),
      );
      const files = new Map<string, Uint8Array>([["team-relay-nostr-key", ALICE_KEY]]);
      const secrets = memorySecrets(files);
      const signerLayer = AssetSigner.layer.pipe(
        Layer.provide(Layer.mergeAll(secrets, NodeCrypto.layerMac)),
      );
      const minted = yield* issuePingDownloadUrl({
        sha256: "a".repeat(64),
        name: "clip.mp4",
        mime: "video/mp4",
      }).pipe(Effect.provide(signerLayer));
      const fake = yield* makeFakeRelay({ checkLevels: true });
      const routeDeps = Layer.mergeAll(
        fakeHttp,
        signerLayer,
        ServerSettings.ServerSettingsService.layerTest({
          teamRelayUrl: RELAY_URL,
          pingFeatures: { files: true },
        }),
        TeamRelay.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              fakeHttp,
              fake.socket,
              secrets,
              ServerSettings.ServerSettingsService.layerTest({ teamRelayUrl: RELAY_URL }),
            ),
          ),
        ),
      );
      const app = yield* HttpRouter.toHttpEffect(layerPingFileDownloadRoute);
      const res = yield* app.pipe(
        Effect.provide(routeDeps),
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request(`http://127.0.0.1${minted.relativeUrl}`, {
              headers: { range: "bytes=500-600" },
            }),
          ),
        ),
      );
      expect(res.status).toBe(416);
      expect(yield* Deferred.isDone(cancelled)).toBe(true);
    }),
  );

  it.effect(
    "splits >500 overview pin ids into batches <=500 and emits targeted live events for files and links only",
    () =>
      Effect.gen(function* () {
        const tmp = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ping-nits-")),
        );
        try {
          const fake = yield* makeFakeRelay({ checkLevels: true });
          const maxIdsPerFilter = { count: 0 };
          fake.setRefuseQuery((filters) => {
            for (const f of filters) {
              if (Array.isArray(f.ids) && f.ids.length > maxIdsPerFilter.count) {
                maxIdsPerFilter.count = f.ids.length;
              }
              if (Array.isArray(f["#e"]) && f["#e"].length > maxIdsPerFilter.count) {
                maxIdsPerFilter.count = f["#e"].length;
              }
            }
            return null;
          });
          const { chat } = yield* openFilesWithConfig(fake, true, tmp);

          // 6 channels × 90 pins = 540 total pinned message ids (>500 relay filter cap).
          const channelIds: Array<string> = [];
          for (let c = 0; c < 6; c++) {
            const gid = (yield* chat.act({
              _tag: "createChannel",
              name: `pins-${c}`,
              private: false,
            })).groupId!;
            channelIds.push(gid);
            const pinIds: Array<string> = [];
            for (let p = 0; p < 90; p++) {
              const msg = signEvent(ALICE_KEY, {
                kind: KIND.chat,
                created_at: NOW + p,
                tags: [["h", gid]],
                content: `pinned ${c}-${p}`,
              });
              fake.events.push(msg);
              pinIds.push(msg.id);
            }
            fake.events.push(
              signEvent(ALICE_KEY, {
                kind: KIND.groupPins,
                created_at: NOW + 100,
                tags: channelPinsTags({ groupId: gid, pins: pinIds }),
                content: "",
              }),
            );
          }

          const overview = yield* chat.overview;
          expect(maxIdsPerFilter.count).toBeLessThanOrEqual(500);
          expect(maxIdsPerFilter.count).toBeGreaterThan(0);
          for (const gid of channelIds) {
            expect(overview.channels.find((c) => c.groupId === gid)?.pins).toHaveLength(90);
          }

          // Live events: new attachment emits files; reaction/edit on it does NOT; link emits links.
          const target = channelIds[0]!;
          const seen = yield* Queue.unbounded<TeamRelayChatEvent>();
          yield* chat.subscribe({ conversation: { _tag: "group", groupId: target } }).pipe(
            Stream.runForEach((event) =>
              event._tag === "pingFilesChanged" ? Queue.offer(seen, event) : Effect.void,
            ),
            Effect.forkScoped,
          );
          yield* Effect.yieldNow;

          const posted = yield* chat.act({
            _tag: "post",
            groupId: target,
            content: "check https://live.example.com",
            attachments: [{ sha256: shaOf(999), name: "a.txt", mime: "text/plain", size: 1 }],
          });
          const e1 = yield* Queue.take(seen);
          const e2 = yield* Queue.take(seen);
          expect([e1, e2].map((e) => (e._tag === "pingFilesChanged" ? e.kind : "")).sort()).toEqual(
            ["files", "links"],
          );

          // Reacting to or editing (without links) the attachment message must NOT emit files.
          yield* chat.act({
            _tag: "react",
            groupId: target,
            eventId: posted.eventId!,
            author: ALICE_KEY.length > 0 ? overview.me : overview.me,
            emoji: "👍",
          });
          yield* chat.act({
            _tag: "edit",
            groupId: target,
            eventId: posted.eventId!,
            content: "plain text edit without url",
          });
          // Send a link-only message as a fence to ensure prior events drained.
          yield* chat.act({
            _tag: "post",
            groupId: target,
            content: "see https://fence.example.com",
          });
          const fence = yield* Queue.take(seen);
          expect(fence).toMatchObject({ _tag: "pingFilesChanged", kind: "links" });
          expect(yield* Queue.size(seen)).toBe(0);
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(tmp, { recursive: true, force: true }));
        }
      }),
  );
});
