import { describe, expect, it } from "@effect/vitest";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePathLayer from "@effect/platform-node/NodePath";
// oxlint-disable effecttsgo/node-builtin-import -- real local HTTP server, fs stat/tmpdir checks for mode 0o600 and cleanup.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import {
  ALICE_KEY,
  BOB_KEY,
  makeFakeRelay,
  memorySecrets,
  NOW,
  RELAY_URL,
  type FakeRelay,
} from "../../../testkit/TeamRelayFakeRelay.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { channelPinsTags, KIND, signEvent } from "../nostr.ts";
import * as TeamRelay from "../TeamRelay.ts";
import * as TeamRelayChat from "../TeamRelayChat.ts";
import * as PingFiles from "./PingFiles.ts";
import {
  cleanupLeftoverPingTempFiles,
  streamCopyBlossomBlob,
  streamDownloadFromBlossom,
  streamUploadToBlossom,
} from "./PingFilesBlossom.ts";
import {
  bookmarkDraft,
  bookmarkFolderDraft,
  bookmarkRemoveDraft,
  isBookmarkEvent,
  isBookmarkReaction,
  projectBookmarks,
} from "./PingFilesBookmarks.ts";
import {
  issuePingDownloadUrl,
  issuePingUploadUrl,
  layerPingFileDownloadRoute,
  layerPingFileUploadRoute,
  parseByteRange,
} from "./PingFilesHttp.ts";

const openFiles = (fake: FakeRelay, filesEnabled: boolean) => {
  const files = new Map<string, Uint8Array>([["team-relay-nostr-key", ALICE_KEY]]);
  const secrets = memorySecrets(files);
  const base = Layer.mergeAll(
    fake.http,
    fake.socket,
    NodeFileSystem.layer,
    NodePathLayer.layer,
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
    })),
  );
};

describe("PingFilesBookmarks wire projection", () => {
  it("projects folders, bookmarks, edits and kind 7 removals, ungrouping orphaned bookmarks", () => {
    const folder = signEvent(ALICE_KEY, {
      ...bookmarkFolderDraft({
        groupId: "general",
        id: "bf_12345678",
        name: "Runbooks",
        emoji: "📁",
      }),
      created_at: 100,
    });
    const bm1 = signEvent(ALICE_KEY, {
      ...bookmarkDraft({
        groupId: "general",
        id: "bm_11111111",
        url: "https://docs.example.com/v1",
        title: "Old title",
        folderId: "bf_12345678",
      }),
      created_at: 101,
    });
    const bm1Updated = signEvent(BOB_KEY, {
      ...bookmarkDraft({
        groupId: "general",
        id: "bm_11111111",
        url: "https://docs.example.com/v2",
        title: "New title",
        emoji: "📌",
        folderId: "bf_12345678",
      }),
      created_at: 105,
    });
    const bm2 = signEvent(BOB_KEY, {
      ...bookmarkDraft({
        groupId: "general",
        id: "bm_22222222",
        url: "https://status.example.com",
        title: "Status",
      }),
      created_at: 102,
    });
    const removeBm2 = signEvent(ALICE_KEY, {
      ...bookmarkRemoveDraft({
        groupId: "general",
        targetEventId: bm2.id,
        itemId: "bm_22222222",
      }),
      created_at: 106,
    });

    expect(isBookmarkEvent(bm1)).toBe(true);
    expect(isBookmarkEvent(folder)).toBe(true);
    expect(isBookmarkReaction(removeBm2)).toBe(true);

    const active = projectBookmarks({
      groupId: "general",
      events: [folder, bm1, bm1Updated, bm2],
      reactions: [removeBm2],
    });
    expect(active.folders).toHaveLength(1);
    expect(active.bookmarks).toHaveLength(1);
    expect(active.bookmarks[0]).toMatchObject({
      id: "bm_11111111",
      title: "New title",
      url: "https://docs.example.com/v2",
      emoji: "📌",
      folderId: "bf_12345678",
    });

    // Removing the folder leaves its bookmark visible ungrouped.
    const removeFolder = signEvent(BOB_KEY, {
      ...bookmarkRemoveDraft({
        groupId: "general",
        targetEventId: folder.id,
        itemId: "bf_12345678",
      }),
      created_at: 110,
    });
    const afterFolderRemoved = projectBookmarks({
      groupId: "general",
      events: [folder, bm1, bm1Updated, bm2],
      reactions: [removeBm2, removeFolder],
    });
    expect(afterFolderRemoved.folders).toHaveLength(0);
    expect(afterFolderRemoved.bookmarks).toHaveLength(1);
    expect(afterFolderRemoved.bookmarks[0]?.folderId).toBeUndefined();
  });
});

describe("PingFiles service and chat filtering", () => {
  it.effect("refuses all PingFiles calls when pingFeatures.files is off", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeRelay({ checkLevels: true });
      const { pingFiles } = yield* openFiles(fake, false);
      const exit = yield* Effect.exit(pingFiles.listFiles({}));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail") {
        expect(exit.cause.reasons[0].error.reason).toBe("disabled");
      }
    }),
  );

  it.effect("hides channel bookmarks from chat history, overview previews and unread counts", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeRelay({ checkLevels: true });
      const { chat, pingFiles } = yield* openFiles(fake, true);
      const { groupId } = yield* chat.act({
        _tag: "createChannel",
        name: "general",
        private: false,
      });
      yield* fake.addMember(groupId!, "bob");
      const normal = signEvent(BOB_KEY, {
        kind: KIND.chat,
        created_at: NOW,
        tags: [["h", groupId!]],
        content: "Hello team",
      });
      const bookmark = signEvent(BOB_KEY, {
        ...bookmarkDraft({
          groupId: groupId!,
          id: "bm_abcdefgh",
          url: "https://docs.example.com",
          title: "Docs",
        }),
        created_at: NOW + 10,
      });
      fake.events.push(normal, bookmark);

      const overview = yield* chat.overview;
      const general = overview.channels.find((c) => c.groupId === groupId)!;
      expect(general.unreadCount).toBe(1);
      expect(general.lastMessage?.text).toBe("Hello team");

      const history = yield* chat.history({ conversation: { _tag: "group", groupId: groupId! } });
      expect(history.messages.map((m) => m.id)).toEqual([normal.id]);

      const listed = yield* pingFiles.listBookmarks({ groupId: groupId! });
      expect(listed.bookmarks.map((b) => b.title)).toEqual(["Docs"]);
    }),
  );

  it.effect(
    "lists files across conversations and links per conversation, excluding deleted and bookmark events",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeRelay({ checkLevels: true });
        const { chat, pingFiles } = yield* openFiles(fake, true);
        const general = (yield* chat.act({
          _tag: "createChannel",
          name: "general",
          private: false,
        })).groupId!;
        const design = (yield* chat.act({
          _tag: "createChannel",
          name: "design",
          private: true,
        })).groupId!;
        yield* fake.addMember(general, "bob");
        yield* fake.addMember(design, "bob");

        const sha1 = "1".repeat(64);
        const sha2 = "2".repeat(64);
        const msg1 = signEvent(ALICE_KEY, {
          kind: KIND.chat,
          created_at: NOW,
          tags: [
            ["h", general],
            ["imeta", `x ${sha1}`, "m application/pdf", "size 1024", "name spec.pdf"],
          ],
          content: "Read [Spec](https://spec.example.com/v1)!",
        });
        const msg2 = signEvent(BOB_KEY, {
          kind: KIND.chat,
          created_at: NOW + 5,
          tags: [
            ["h", design],
            ["imeta", `x ${sha2}`, "m image/png", "size 2048", "name mock.png"],
          ],
          content: "Mockup attached",
        });
        const bookmark = signEvent(ALICE_KEY, {
          ...bookmarkDraft({
            groupId: general,
            id: "bm_99999999",
            url: "https://bookmark-only.example.com",
            title: "Not a chat link",
          }),
          created_at: NOW + 8,
        });
        fake.events.push(msg1, msg2, bookmark);

        const all = yield* pingFiles.listFiles({});
        expect(all.files.map((f) => f.name)).toEqual(["mock.png", "spec.pdf"]);

        const pdfs = yield* pingFiles.listFiles({ category: "pdf", query: "spec" });
        expect(pdfs.files.map((f) => f.name)).toEqual(["spec.pdf"]);

        const links = yield* pingFiles.listLinks({ groupId: general });
        expect(links.links).toHaveLength(1);
        expect(links.links[0]).toMatchObject({
          url: "https://spec.example.com/v1",
          label: "Spec",
          host: "spec.example.com",
        });
      }),
  );

  it.effect(
    "adds, updates and removes bookmarks and folders via actBookmark and rejects unsafe URLs",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeRelay({ checkLevels: true });
        const { chat, pingFiles } = yield* openFiles(fake, true);
        const groupId = (yield* chat.act({
          _tag: "createChannel",
          name: "general",
          private: false,
        })).groupId!;

        const badUrl = yield* Effect.exit(
          pingFiles.actBookmark({
            _tag: "upsertBookmark",
            groupId,
            url: "javascript:alert(1)",
            title: "Nope",
          }),
        );
        expect(Exit.isFailure(badUrl)).toBe(true);

        const createdFolder = yield* pingFiles.actBookmark({
          _tag: "upsertFolder",
          groupId,
          name: "Docs",
          emoji: "📚",
        });
        const folderId = createdFolder.folders[0]!.id;

        const createdBookmark = yield* pingFiles.actBookmark({
          _tag: "upsertBookmark",
          groupId,
          url: "https://example.com/guide",
          title: "Guide",
          folderId,
        });
        expect(createdBookmark.bookmarks).toHaveLength(1);
        expect(createdBookmark.bookmarks[0]?.folderId).toBe(folderId);

        const removed = yield* pingFiles.actBookmark({
          _tag: "removeBookmark",
          groupId,
          id: createdBookmark.bookmarks[0]!.id,
        });
        expect(removed.bookmarks).toHaveLength(0);
      }),
  );

  it.effect("keeps a bookmark or folder edit when the previous editor's clock was ahead", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeRelay({ checkLevels: true });
      const { chat, pingFiles } = yield* openFiles(fake, true);
      const groupId = (yield* chat.act({
        _tag: "createChannel",
        name: "general",
        private: false,
      })).groupId!;
      yield* fake.addMember(groupId, "p-bob");

      // Bob's clock is 120 seconds ahead of NOW.
      const futureFolder = signEvent(BOB_KEY, {
        ...bookmarkFolderDraft({
          groupId,
          id: "bf_ahead123",
          name: "Old Folder",
          emoji: "📁",
        }),
        created_at: NOW + 120,
      });
      const futureBookmark = signEvent(BOB_KEY, {
        ...bookmarkDraft({
          groupId,
          id: "bm_ahead123",
          url: "https://old.example.com",
          title: "Old Title",
          emoji: "🔗",
          folderId: "bf_ahead123",
        }),
        created_at: NOW + 120,
      });
      fake.events.push(futureFolder, futureBookmark);

      const editedBookmark = yield* pingFiles.actBookmark({
        _tag: "upsertBookmark",
        groupId,
        id: "bm_ahead123",
        url: "https://new.example.com",
        title: "New Title",
        folderId: "bf_ahead123",
      });
      expect(editedBookmark.bookmarks).toHaveLength(1);
      expect(editedBookmark.bookmarks[0]).toMatchObject({
        id: "bm_ahead123",
        title: "New Title",
        url: "https://new.example.com/",
        emoji: "🔗",
        folderId: "bf_ahead123",
        updatedAt: NOW + 121,
      });

      const editedFolder = yield* pingFiles.actBookmark({
        _tag: "upsertFolder",
        groupId,
        id: "bf_ahead123",
        name: "Renamed Folder",
      });
      expect(editedFolder.folders).toHaveLength(1);
      expect(editedFolder.folders[0]).toMatchObject({
        id: "bf_ahead123",
        name: "Renamed Folder",
        emoji: "📁",
        updatedAt: NOW + 121,
      });
    }),
  );

  it.effect(
    "filters deleted or purged pins from overview so the pin badge counts what the list shows",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeRelay({ checkLevels: true });
        const { chat } = yield* openFiles(fake, true);
        const groupId = (yield* chat.act({
          _tag: "createChannel",
          name: "general",
          private: false,
        })).groupId!;
        const liveMsg = signEvent(ALICE_KEY, {
          kind: KIND.chat,
          created_at: NOW,
          tags: [["h", groupId]],
          content: "still here",
        });
        const deletedMsg = signEvent(ALICE_KEY, {
          kind: KIND.chat,
          created_at: NOW + 1,
          tags: [["h", groupId]],
          content: "gone",
        });
        const deletion = signEvent(ALICE_KEY, {
          kind: KIND.deletion,
          created_at: NOW + 2,
          tags: [
            ["h", groupId],
            ["e", deletedMsg.id],
          ],
          content: "",
        });
        const purgedId = "9".repeat(64);
        const pinEvent = signEvent(ALICE_KEY, {
          kind: KIND.groupPins,
          created_at: NOW + 3,
          tags: channelPinsTags({ groupId, pins: [deletedMsg.id, purgedId, liveMsg.id] }),
          content: "",
        });
        fake.events.push(liveMsg, deletedMsg, deletion, pinEvent);

        const overview = yield* chat.overview;
        const general = overview.channels.find((c) => c.groupId === groupId)!;
        expect(general.pins).toEqual([liveMsg.id]);
      }),
  );

  it.effect("does not query or subscribe to kind 39010 pins when pingFeatures.files is off", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeRelay({ checkLevels: true });
      const seenPinQueries: Array<Record<string, unknown>> = [];
      fake.setRefuseQuery((filters) => {
        for (const f of filters) {
          if (Array.isArray(f.kinds) && f.kinds.includes(KIND.groupPins)) {
            seenPinQueries.push(f);
          }
        }
        return null;
      });
      const { chat } = yield* openFiles(fake, false);
      yield* chat.overview;
      expect(seenPinQueries).toHaveLength(0);
    }),
  );

  it.effect(
    "propagates relay errors when the deletion query fails instead of showing deleted files as live",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeRelay({ checkLevels: true });
        const { chat, pingFiles } = yield* openFiles(fake, true);
        const groupId = (yield* chat.act({
          _tag: "createChannel",
          name: "general",
          private: false,
        })).groupId!;
        const sha1 = "a".repeat(64);
        fake.events.push(
          signEvent(ALICE_KEY, {
            kind: KIND.chat,
            created_at: NOW,
            tags: [
              ["h", groupId],
              ["imeta", `x ${sha1}`, "m application/pdf", "size 128", "name secret.pdf"],
            ],
            content: "attached",
          }),
        );
        fake.setRefuseQuery((filters) =>
          filters.some((f) => Array.isArray(f.kinds) && f.kinds.includes(KIND.deletion))
            ? "restricted: relay overloaded"
            : null,
        );

        const exit = yield* Effect.exit(pingFiles.listFiles({ groupId }));
        expect(Exit.isFailure(exit)).toBe(true);
      }),
  );

  it.effect(
    "fails a cross-conversation forward when a file cannot be copied while pingFeatures.files is on",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeRelay({ checkLevels: true });
        const { chat } = yield* openFiles(fake, true);
        const source = (yield* chat.act({
          _tag: "createChannel",
          name: "source",
          private: false,
        })).groupId!;
        const dest = (yield* chat.act({
          _tag: "createChannel",
          name: "dest",
          private: false,
        })).groupId!;
        const missing = {
          sha256: "f".repeat(64),
          name: "missing.pdf",
          mime: "application/pdf",
          size: 42,
        };
        const posted = (yield* chat.act({
          _tag: "post",
          groupId: source,
          content: "important doc",
          attachments: [missing],
        })).eventId!;

        const exit = yield* Effect.exit(
          chat.act({
            _tag: "forward",
            sourceGroupId: source,
            eventId: posted,
            groupId: dest,
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const destHistory = yield* chat.history({ conversation: { _tag: "group", groupId: dest } });
        expect(destHistory.messages).toHaveLength(0);
      }),
  );
});

describe("PingFilesBlossom streaming and PingFilesHttp security headers", () => {
  it.effect("streams upload, copy and bounded download with sandbox CSP and safe MIME types", () =>
    Effect.gen(function* () {
      const store = new Map<string, { bytes: Uint8Array; mime: string; groups: Set<string> }>();
      let lastUploadContentLength: string | undefined;

      const streamingHttp = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            const url = new URL(request.url);
            if (url.pathname === "/upload" && request.method === "PUT") {
              let bytes: Uint8Array;
              if (request.body._tag === "Raw" && request.body.body instanceof Blob) {
                const rawBlob = request.body.body;
                lastUploadContentLength = String(rawBlob.size);
                bytes = new Uint8Array(yield* Effect.promise(() => rawBlob.arrayBuffer()));
              } else {
                lastUploadContentLength = request.headers["content-length"];
                const chunks =
                  request.body._tag === "Stream"
                    ? yield* Stream.runCollect(Stream.orDie(request.body.stream))
                    : request.body._tag === "Uint8Array"
                      ? [request.body.body]
                      : [];
                const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
                bytes = new Uint8Array(total);
                let offset = 0;
                for (const chunk of chunks) {
                  bytes.set(chunk, offset);
                  offset += chunk.byteLength;
                }
              }
              const digest = bytesToHex(sha256(bytes));
              const mime = request.headers["content-type"] ?? "application/octet-stream";
              const existing = store.get(digest) ?? { bytes, mime, groups: new Set<string>() };
              existing.groups.add("uploaded");
              store.set(digest, existing);
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ sha256: digest, size: bytes.byteLength }, { status: 200 }),
              );
            }
            const sha = url.pathname.slice(1);
            const blob = store.get(sha);
            if (!blob) {
              return HttpClientResponse.fromWeb(
                request,
                new Response("Not found", { status: 404 }),
              );
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response(blob.bytes, {
                status: 200,
                headers: {
                  "content-type": blob.mime,
                  "content-length": String(blob.bytes.byteLength),
                },
              }),
            );
          }),
        ),
      );

      const payload = new TextEncoder().encode("<script>alert('xss')</script>".repeat(40));
      const deps = Layer.mergeAll(streamingHttp, NodeFileSystem.layer, NodePathLayer.layer);

      const uploaded = yield* streamUploadToBlossom({
        relayUrl: RELAY_URL,
        secretKey: ALICE_KEY,
        groupId: "general",
        mime: "text/html",
        expectedSize: payload.byteLength,
        bodyStream: Stream.fromIterable([payload.subarray(0, 100), payload.subarray(100)]),
      }).pipe(Effect.provide(deps));

      expect(lastUploadContentLength).toBe(String(payload.byteLength));
      expect(uploaded.sha256).toBe(bytesToHex(sha256(payload)));
      expect(uploaded.size).toBe(payload.byteLength);

      const copied = yield* streamCopyBlossomBlob({
        relayUrl: RELAY_URL,
        secretKey: ALICE_KEY,
        sha256: uploaded.sha256,
        destinationGroupId: "design",
        mime: "text/html",
      }).pipe(Effect.provide(deps));
      expect(copied.sha256).toBe(uploaded.sha256);

      const downloaded = yield* streamDownloadFromBlossom({
        relayUrl: RELAY_URL,
        secretKey: ALICE_KEY,
        sha256: uploaded.sha256,
      }).pipe(Effect.provide(deps));
      expect(downloaded.contentLength).toBe(payload.byteLength);

      // Verify HTTP download route applies sandbox CSP, nosniff, no-store, safe MIME and maxBytes.
      const files = new Map<string, Uint8Array>([["team-relay-nostr-key", ALICE_KEY]]);
      const secrets = memorySecrets(files);
      const signerLayer = AssetSigner.layer.pipe(
        Layer.provide(Layer.mergeAll(secrets, NodeCrypto.layerMac)),
      );
      const minted = yield* issuePingDownloadUrl({
        sha256: uploaded.sha256,
        name: "evil.html",
        mime: "text/html",
        maxBytes: 64,
      }).pipe(Effect.provide(signerLayer));

      const fake = yield* makeFakeRelay({ checkLevels: true });
      const routeDeps = Layer.mergeAll(
        streamingHttp,
        NodeFileSystem.layer,
        NodePathLayer.layer,
        signerLayer,
        ServerSettings.ServerSettingsService.layerTest({
          teamRelayUrl: RELAY_URL,
          pingFeatures: { files: true },
        }),
        TeamRelay.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              streamingHttp,
              fake.socket,
              secrets,
              ServerSettings.ServerSettingsService.layerTest({ teamRelayUrl: RELAY_URL }),
            ),
          ),
        ),
      );
      const app = yield* HttpRouter.toHttpEffect(layerPingFileDownloadRoute);
      const response = yield* app.pipe(
        Effect.provide(routeDeps),
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(new Request(`http://127.0.0.1${minted.relativeUrl}`)),
        ),
      );
      expect(response.status).toBe(200);
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
      expect(response.headers["cache-control"]).toBe("private, no-store");
      expect(response.headers["content-type"]).toBe("text/plain; charset=utf-8");
      expect(response.headers["content-length"]).toBe("64");

      // Verify HTTP Range requests for video/audio seeking (206 Partial Content and 416).
      const mediaUrl = yield* issuePingDownloadUrl({
        sha256: uploaded.sha256,
        name: "clip.mp4",
        mime: "video/mp4",
      }).pipe(Effect.provide(signerLayer));
      const ranged = yield* app.pipe(
        Effect.provide(routeDeps),
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request(`http://127.0.0.1${mediaUrl.relativeUrl}`, {
              headers: { range: "bytes=10-29" },
            }),
          ),
        ),
      );
      expect(ranged.status).toBe(206);
      expect(ranged.headers["accept-ranges"]).toBe("bytes");
      expect(ranged.headers["content-range"]).toBe(`bytes 10-29/${payload.byteLength}`);
      expect(ranged.headers["content-length"]).toBe("20");
      expect(parseByteRange("bytes=999999-", 100)).toEqual({ _tag: "unsatisfiable" });

      const outOfBounds = yield* app.pipe(
        Effect.provide(routeDeps),
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request(`http://127.0.0.1${mediaUrl.relativeUrl}`, {
              headers: { range: `bytes=${payload.byteLength + 10}-` },
            }),
          ),
        ),
      );
      expect(outOfBounds.status).toBe(416);
      expect(outOfBounds.headers["content-range"]).toBe(`bytes */${payload.byteLength}`);

      // Verify >50 MB uploads over an indirect/proxied route are refused with 413.
      const largeUploadUrl = yield* issuePingUploadUrl({
        groupId: "general",
        name: "big.bin",
        mime: "application/octet-stream",
        size: PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1,
      }).pipe(Effect.provide(signerLayer));
      const uploadApp = yield* HttpRouter.toHttpEffect(layerPingFileUploadRoute);
      const indirectBlocked = yield* uploadApp.pipe(
        Effect.provide(routeDeps),
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request(`https://tunnel.example.test${largeUploadUrl.relativeUrl}`, {
              method: "POST",
              headers: {
                "x-forwarded-for": "203.0.113.10",
                "content-length": String(PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1),
              },
            }),
          ),
        ),
      );
      expect(indirectBlocked.status).toBe(413);
    }),
  );

  it.effect(
    "cleans up leftover ping-upload-* and ping-copy-* temp files and reports ENOSPC as full disk",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ping-cleanup-test-")),
        );
        try {
          const leftoverUpload = NodePath.join(tempDir, "ping-upload-old.part");
          const leftoverCopy = NodePath.join(tempDir, "ping-copy-old.part");
          const unrelated = NodePath.join(tempDir, "keep-me.txt");
          yield* Effect.promise(() =>
            Promise.all([
              NodeFSP.writeFile(leftoverUpload, "a"),
              NodeFSP.writeFile(leftoverCopy, "b"),
              NodeFSP.writeFile(unrelated, "c"),
            ]),
          );

          yield* cleanupLeftoverPingTempFiles(tempDir).pipe(
            Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePathLayer.layer)),
          );
          const remaining = yield* Effect.promise(() => NodeFSP.readdir(tempDir));
          expect(remaining).toEqual(["keep-me.txt"]);

          // Verify ENOSPC during staged write is reported clearly with status 507.
          const enospc = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
          const diskFullExit = yield* Effect.exit(
            streamUploadToBlossom({
              relayUrl: RELAY_URL,
              secretKey: ALICE_KEY,
              groupId: "general",
              mime: "text/plain",
              expectedSize: 5,
              bodyStream: Stream.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "write",
                  pathOrDescriptor: leftoverUpload,
                  cause: enospc,
                }),
              ),
            }).pipe(
              Effect.provide(
                Layer.mergeAll(FetchHttpClient.layer, NodeFileSystem.layer, NodePathLayer.layer),
              ),
            ),
          );
          expect(Exit.isFailure(diskFullExit)).toBe(true);
          if (Exit.isFailure(diskFullExit) && diskFullExit.cause.reasons[0]?._tag === "Fail") {
            expect(diskFullExit.cause.reasons[0].error.status).toBe(507);
            expect(diskFullExit.cause.reasons[0].error.detail).toContain("disk space");
          }
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(tempDir, { recursive: true, force: true }));
        }
      }),
  );

  it.effect(
    "sends a real Content-Length header through FetchHttpClient so Blossom never returns 411",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const blobs = new Map<string, { bytes: Uint8Array; mime: string }>();
          const seenLengths: Array<string | undefined> = [];

          const server = yield* Effect.acquireRelease(
            Effect.callback<NodeHttp.Server>((resume) => {
              const httpServer = NodeHttp.createServer((req, res) => {
                if (req.method === "PUT" && req.url === "/upload") {
                  seenLengths.push(req.headers["content-length"]);
                  const length = Number(req.headers["content-length"]);
                  if (
                    req.headers["content-length"] === undefined ||
                    !Number.isSafeInteger(length)
                  ) {
                    res.writeHead(411, {
                      "content-type": "application/json",
                      "x-reason": "send Content-Length",
                    });
                    res.end(JSON.stringify({ error: "send Content-Length" }));
                    return;
                  }
                  const chunks: Array<Buffer> = [];
                  req.on("data", (chunk: Buffer) => chunks.push(chunk));
                  req.on("end", () => {
                    const bytes = new Uint8Array(Buffer.concat(chunks));
                    const digest = bytesToHex(sha256(bytes));
                    blobs.set(digest, {
                      bytes,
                      mime: req.headers["content-type"] ?? "application/octet-stream",
                    });
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify({ sha256: digest, size: bytes.byteLength }));
                  });
                  return;
                }
                if (req.method === "GET" && req.url) {
                  const sha = req.url.slice(1);
                  const found = blobs.get(sha);
                  if (!found) {
                    res.writeHead(404);
                    res.end();
                    return;
                  }
                  res.writeHead(200, {
                    "content-type": found.mime,
                    "content-length": String(found.bytes.byteLength),
                  });
                  res.end(found.bytes);
                  return;
                }
                res.writeHead(404);
                res.end();
              });
              httpServer.listen(0, "127.0.0.1", () => resume(Effect.succeed(httpServer)));
            }),
            (httpServer) =>
              Effect.callback<void>((resume) => {
                httpServer.close(() => resume(Effect.void));
              }),
          );

          const address = server.address();
          if (!address || typeof address === "string") throw new Error("Expected TCP address");
          const relayUrl = `ws://127.0.0.1:${address.port}/`;
          const payload = new TextEncoder().encode("real fetch content-length proof ".repeat(64));
          const deps = Layer.mergeAll(
            FetchHttpClient.layer,
            NodeFileSystem.layer,
            NodePathLayer.layer,
          );

          const uploaded = yield* streamUploadToBlossom({
            relayUrl,
            secretKey: ALICE_KEY,
            groupId: "general",
            mime: "text/plain",
            expectedSize: payload.byteLength,
            bodyStream: Stream.fromIterable([payload.subarray(0, 256), payload.subarray(256)]),
          }).pipe(Effect.provide(deps));
          expect(uploaded.sha256).toBe(bytesToHex(sha256(payload)));
          expect(uploaded.size).toBe(payload.byteLength);

          const copied = yield* streamCopyBlossomBlob({
            relayUrl,
            secretKey: ALICE_KEY,
            sha256: uploaded.sha256,
            destinationGroupId: "design",
            mime: "text/plain",
          }).pipe(Effect.provide(deps));
          expect(copied.sha256).toBe(uploaded.sha256);
          expect(seenLengths).toEqual([String(payload.byteLength), String(payload.byteLength)]);
        }),
      ),
  );
});
