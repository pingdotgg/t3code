import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { SpaceDriveFileId } from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import { GoogleDriveClient } from "../types.ts";
import * as FakeGoogle from "./FakeGoogle.testkit.ts";
import * as GoogleClient from "./GoogleClient.ts";

const layerFor = (fake: FakeGoogle.FakeGoogle) =>
  GoogleClient.layer.pipe(Layer.provide(fake.layer), Layer.provide(NodeServices.layer));

const DOC = SpaceDriveFileId.make("doc-1");

it.effect("writes by UTF-16 index and refuses a stale revision", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  fake.addDocument("doc-1", "Notes", ["a😀b", { table: [["x", "y"]] }, "end"]);
  const token = Redacted.make(fake.grant().accessToken);
  return Effect.gen(function* () {
    const google = yield* GoogleDriveClient;
    const before = yield* google.getDocument(token, DOC);
    assert.deepStrictEqual(
      before.body.content.map((element) => [element.startIndex ?? 0, element.endIndex]),
      [
        [0, 1],
        [1, 6],
        [6, 15],
        [15, 19],
      ],
    );
    const write = {
      fileId: DOC,
      requiredRevisionId: before.revisionId,
      // Highest index first: the second cell, then after the emoji.
      requests: [
        { insertText: { location: { index: 13 }, text: "!" } },
        { deleteContentRange: { range: { startIndex: 4, endIndex: 5 } } },
        { insertText: { location: { index: 4 }, text: "c" } },
      ],
    };
    yield* google.batchUpdate(token, write);
    assert.strictEqual(fake.text("doc-1"), "a😀c\nx\ny!\nend\n");
    const stale = yield* Effect.flip(google.batchUpdate(token, write));
    assert.strictEqual(stale.reason, "revision_mismatch");
    assert.strictEqual(fake.text("doc-1"), "a😀c\nx\ny!\nend\n");
  }).pipe(Effect.provide(layerFor(fake)));
});

it.effect("retries 429 and 5xx a bounded number of times", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  fake.addDocument("doc-1", "Notes", ["hello"]);
  const token = Redacted.make(fake.grant().accessToken);
  return Effect.gen(function* () {
    const google = yield* GoogleDriveClient;
    fake.fail({ match: "/documents/", status: 429, times: 2 });
    const recovered = yield* google.getDocument(token, DOC).pipe(Effect.forkChild);
    yield* TestClock.adjust("10 seconds");
    assert.strictEqual((yield* Fiber.join(recovered)).documentId, "doc-1");

    fake.fail({ match: "/documents/", status: 503, times: 10 });
    const failed = yield* google.getDocument(token, DOC).pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("10 seconds");
    assert.strictEqual((yield* Fiber.join(failed)).reason, "unavailable");
    assert.strictEqual(fake.requests.length, 6);
  }).pipe(Effect.provide(layerFor(fake)));
});

it.effect("reads a used-up daily quota as rate limiting, not lost access", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  const token = Redacted.make(fake.grant().accessToken);
  return Effect.gen(function* () {
    const google = yield* GoogleDriveClient;
    fake.fail({
      match: "/files/",
      status: 403,
      times: 10,
      body: { error: { errors: [{ domain: "usageLimits", reason: "dailyLimitExceeded" }] } },
    });
    const failed = yield* google.fileMetadata(token, DOC).pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("10 seconds");
    assert.strictEqual((yield* Fiber.join(failed)).reason, "rate_limited");
  }).pipe(Effect.provide(layerFor(fake)));
});

it.effect("downloads images from Google content hosts only, and never sends them the token", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  const image = "https://lh3.googleusercontent.com/image-1";
  fake.addImage(image, new Uint8Array([1, 2, 3]));
  fake.addFile("pdf-1", "a.pdf", "application/pdf", new Uint8Array(8));
  const token = Redacted.make(fake.grant().accessToken);
  return Effect.gen(function* () {
    const google = yield* GoogleDriveClient;
    const downloaded = yield* google.downloadImage(token, { contentUri: image, maxBytes: 3 });
    assert.deepStrictEqual([...downloaded.bytes], [1, 2, 3]);
    assert.strictEqual(fake.requests.at(-1)?.authorization, null);

    const sent = fake.requests.length;
    for (const contentUri of [
      "http://lh3.googleusercontent.com/image-1",
      "https://googleusercontent.com.example.test/image-1",
      "https://lh3.googleusercontent.com:8443/image-1",
      "https://127.0.0.1/image-1",
    ]) {
      const refused = yield* Effect.flip(google.downloadImage(token, { contentUri, maxBytes: 3 }));
      assert.strictEqual(refused.reason, "forbidden");
    }
    assert.strictEqual(fake.requests.length, sent);

    fake.fail({
      match: "alt=media",
      status: 302,
      headers: { location: "https://example.test/elsewhere" },
    });
    const file = { fileId: SpaceDriveFileId.make("pdf-1"), maxBytes: 8 };
    const redirected = yield* Effect.flip(google.downloadFile(token, file));
    assert.strictEqual(redirected.reason, "invalid_response");
    const large = yield* Effect.flip(google.downloadFile(token, { ...file, maxBytes: 7 }));
    assert.strictEqual(large.reason, "too_large");
  }).pipe(Effect.provide(layerFor(fake)));
});

it.effect("stays on the pinned tab after a reorder and names it in writes", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  fake.addDocument("doc-1", "Notes", ["hello"]);
  const token = Redacted.make(fake.grant().accessToken);
  const tab = (tabId: string, content: ReadonlyArray<unknown>) => ({
    tabProperties: { tabId },
    documentTab: { body: { content } },
  });
  return Effect.gen(function* () {
    const google = yield* GoogleDriveClient;
    fake.fail({
      match: "includeTabsContent=true",
      status: 200,
      body: { documentId: "doc-1", tabs: [tab("t.new", []), tab("t.0", [{ endIndex: 1 }])] },
    });
    const document = yield* google.getDocument(token, DOC, "t.0");
    assert.deepStrictEqual([document.tabId, document.body.content], ["t.0", [{ endIndex: 1 }]]);

    yield* google.batchUpdate(token, {
      fileId: DOC,
      requiredRevisionId: "rev-1",
      tabId: "t.0",
      requests: [{ insertText: { location: { index: 1 }, text: "a" } }],
    });
    assert.include(fake.requests.at(-1)!.body, '"location":{"index":1,"tabId":"t.0"}');

    fake.fail({
      match: "includeTabsContent=true",
      status: 403,
      body: { error: { status: "PERMISSION_DENIED", details: [{ reason: "SERVICE_DISABLED" }] } },
    });
    const disabled = yield* Effect.flip(google.getDocument(token, DOC));
    assert.strictEqual(disabled.reason, "api_disabled");
  }).pipe(Effect.provide(layerFor(fake)));
});
