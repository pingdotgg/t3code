import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as C from "@t2code/contracts/spaces";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as Settings from "../../serverSettings.ts";
import { env, fixture, identity, recoveryIntent } from "../service/Spaces.testkit.ts";
import * as SpacesService from "../SpacesService.ts";
import * as DriveService from "./DriveService.ts";
import * as FakeGoogle from "./google/FakeGoogle.testkit.ts";

const PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpUqgAAAABJRU5ErkJggg==",
    "base64",
  ),
);
const IMAGE_URI = "https://lh3.googleusercontent.com/doc-image";

const harness = <A, E>(
  fake: FakeGoogle.FakeGoogle,
  use: Effect.Effect<
    A,
    E,
    DriveService.SpacesDrive | SpacesService.SpacesService | Settings.ServerSettingsService
  >,
) =>
  fixture(() =>
    Effect.gen(function* () {
      const settings = yield* Settings.ServerSettingsService;
      yield* settings.updateSettings({ googleDriveEnabled: true });
      return yield* use.pipe(
        Effect.provide(
          DriveService.layer.pipe(
            Layer.provide(fake.layer),
            Layer.provide(identity),
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t2-drive-test-" })),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
    }),
  ).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const runImport = Effect.fnUntraced(function* (
  fake: FakeGoogle.FakeGoogle,
  pickedFileIds: ReadonlyArray<string>,
  reconnectAccountId?: C.SpaceDriveAccountId,
  managesAccounts = true,
) {
  const drive = yield* DriveService.SpacesDrive;
  const spaces = yield* SpacesService.SpacesService;
  const { defaultSpaceId } = yield* spaces.listSpaces(env);
  const events: Array<C.SpaceDriveImportEvent> = [];
  yield* drive
    .importStart(
      {
        ...env,
        spaceId: defaultSpaceId,
        keepInSync: true,
        ...(reconnectAccountId === undefined ? {} : { reconnectAccountId }),
      },
      "session",
      managesAccounts,
    )
    .pipe(
      Stream.runForEach((event) => {
        events.push(event);
        return event.type === "authorization"
          ? drive.submitCallback(
              {
                ...env,
                attemptId: event.attemptId,
                callbackUrl: fake.authorize(event.authorizationUrl, { pickedFileIds }),
              },
              "session",
            )
          : Effect.void;
      }),
    );
  const completed = events.at(-1);
  if (completed?.type !== "completed") return yield* Effect.die("import did not complete");
  return completed;
});

/** A fake with one linked Doc of three paragraphs, and the page it became. */
const linkDoc = Effect.fnUntraced(function* (fake: FakeGoogle.FakeGoogle) {
  const drive = yield* DriveService.SpacesDrive;
  yield* drive.configureApp({
    ...env,
    clientId: fake.app.clientId,
    clientSecret: fake.app.clientSecret,
  });
  fake.addDocument("doc", "Notes", ["Alpha", "Beta", "Gamma"]);
  const completed = yield* runImport(fake, ["doc"]);
  const pageId = completed.results[0]!.pageId!;
  // Waits out the catch-up cycle that starting to sync runs.
  yield* drive.syncNow({ ...env, pageId });
  return { pageId, accountId: completed.accountId, target: { ...env, pageId } };
});

// The watcher reads the database before it registers a timer, so one adjust can come too early.
const advanceUntil = <A, E, R>(done: Effect.Effect<A, E, R>, step: "10 seconds" | "30 seconds") =>
  Effect.raceFirst(done, Effect.forever(TestClock.adjust(step)));

const readBlocks = Effect.fnUntraced(function* (pageId: C.SpacePageId) {
  const spaces = yield* SpacesService.SpacesService;
  const { page } = yield* spaces.getPage({ ...env, pageId });
  const { blocks } = yield* spaces.readBlocks({ ...env, pageId, revision: page.revision });
  return { page, blocks };
});

const textOf = (block: C.SpaceBlock) =>
  ((block.content as { runs?: C.SpaceRichText }).runs ?? []).map((run) => run.text).join("");

const pageText = (pageId: C.SpacePageId) =>
  Effect.map(readBlocks(pageId), ({ blocks }) => blocks.map(textOf));

/** Types in Spaces: rewrites the block that reads `from`, or deletes it when `to` is null. */
const editPage = Effect.fnUntraced(function* (
  pageId: C.SpacePageId,
  from: string,
  to: string | null,
) {
  const spaces = yield* SpacesService.SpacesService;
  const { page, blocks } = yield* readBlocks(pageId);
  const { mutationAdmission } = yield* spaces.getPage({ ...env, pageId });
  const block = blocks.find((item) => textOf(item) === from)!;
  yield* spaces.applyBlockBatch({
    ...env,
    receiptEpoch: mutationAdmission.epoch,
    mutationId: `edit-${page.revision}`,
    pageId,
    baseRevision: page.revision,
    generation: 0,
    mutations: [
      to === null
        ? { kind: "delete", blockId: block.id }
        : {
            kind: "replace",
            block: { ...block, content: { runs: [{ text: to, marks: [] }] } },
          },
    ],
  });
});

/** Types at the start of the Doc paragraph that reads `paragraph`. */
const editDoc = (fake: FakeGoogle.FakeGoogle, paragraph: string, typed: string) =>
  fake.edit("doc", [
    { insertText: { location: { index: fake.text("doc").indexOf(paragraph) + 1 }, text: typed } },
  ]);

const writes = (fake: FakeGoogle.FakeGoogle) =>
  fake.requests.filter((request) => request.url.endsWith(":batchUpdate")).length;

it.effect("imports each picked file on its own and keeps only Docs linked", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  fake.addImage(IMAGE_URI, PNG);
  fake.addDocument("doc", "Plan", [
    { runs: ["Title"], namedStyleType: "HEADING_1" },
    { runs: ["One"], bullet: { kind: "bulleted" } },
    { runs: ["Nested"], bullet: { kind: "bulleted", level: 1 } },
    { image: { objectId: "image-1", contentUri: IMAGE_URI } },
    { image: { objectId: "image-2", contentUri: `${IMAGE_URI}-gone` } },
    { image: { objectId: "image-3", contentUri: `${IMAGE_URI}-bad` } },
  ]);
  fake.addFile("photo", "photo.png", "image/png", PNG);
  fake.addFile("sheet", "Budget", "application/vnd.google-apps.spreadsheet", new Uint8Array());
  fake.addFile("broken", "broken.png", "image/png", new Uint8Array([1, 2, 3]));
  // Refused uploads must not keep the two upload slots from the files after them.
  fake.addFile("broken-2", "broken-2.png", "image/png", new Uint8Array([4, 5, 6]));
  fake.addImage(`${IMAGE_URI}-bad`, new Uint8Array([7, 8, 9]));
  return harness(
    fake,
    Effect.gen(function* () {
      const drive = yield* DriveService.SpacesDrive;
      yield* drive.configureApp({
        ...env,
        clientId: fake.app.clientId,
        clientSecret: fake.app.clientSecret,
      });
      // Adding an account takes more than the right to import.
      const refused = yield* Effect.flip(runImport(fake, ["doc"], undefined, false));
      assert.deepStrictEqual(refused, new C.SpaceDriveError({ reason: "account_not_found" }));
      assert.deepStrictEqual((yield* drive.status(env)).accounts, []);
      const { results, accountId } = yield* runImport(fake, [
        "doc",
        "broken",
        "broken-2",
        "photo",
        "sheet",
        "gone",
      ]);
      assert.strictEqual(results[0]!.omittedImages, 2);
      assert.deepStrictEqual(
        results.map((result) => [result.outcome, result.linked, result.reason]),
        [
          ["imported", true, undefined],
          ["failed", false, "write_failed"],
          ["failed", false, "write_failed"],
          ["copied", false, undefined],
          ["skipped", false, "unsupported_type"],
          ["failed", false, "access_denied"],
        ],
      );
      const { blocks } = yield* readBlocks(results[0]!.pageId!);
      const heading = blocks[0]!;
      const item = blocks.find((block) => textOf(block) === "One")!;
      assert.deepStrictEqual(
        blocks.map((block) => block.type),
        ["heading", "bulleted_item", "bulleted_item", "image"],
      );
      assert.strictEqual(heading.parentId, null);
      assert.strictEqual(blocks.find((block) => textOf(block) === "Nested")!.parentId, item.id);

      // What was just imported needs no write on either side.
      const target = { ...env, pageId: results[0]!.pageId! };
      const before = (yield* readBlocks(target.pageId)).page.revision;
      const synced = yield* drive.syncNow(target);
      assert.strictEqual(synced.link?.state, "synced");
      assert.strictEqual(writes(fake), 0);
      assert.strictEqual((yield* readBlocks(target.pageId)).page.revision, before);

      assert.deepStrictEqual((yield* drive.status(env)).accounts, [
        { accountId, label: "Test account-1", needsReconnect: false, linkCount: 1 },
      ]);
      const again = yield* runImport(fake, ["doc"]);
      assert.deepStrictEqual(
        [again.results[0]!.reason, again.results[0]!.pageId],
        ["already_linked", target.pageId],
      );
    }),
  );
});

it.effect("carries edits both ways and keeps both versions of a paragraph edited twice", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  return harness(
    fake,
    Effect.gen(function* () {
      const drive = yield* DriveService.SpacesDrive;
      const spaces = yield* SpacesService.SpacesService;
      const { pageId, target } = yield* linkDoc(fake);

      yield* editPage(pageId, "Alpha", "Alpha from Spaces");
      editDoc(fake, "Gamma", "Google ");
      yield* drive.syncNow(target);
      const merged = ["Alpha from Spaces", "Beta", "Google Gamma"];
      assert.deepStrictEqual(yield* pageText(pageId), merged);
      assert.strictEqual(fake.text("doc"), `${merged.join("\n")}\n`);
      const { entries } = yield* spaces.listPageRevisions({ ...env, pageId });
      assert.deepInclude(
        entries.map((entry) => entry.actor),
        { kind: "agent", label: "Google Drive", sync: true },
      );

      for (const keep of ["spaces", "google"] as const) {
        const [, beta] = yield* pageText(pageId);
        yield* editPage(pageId, beta!, `spaces ${keep}`);
        fake.edit("doc", [
          {
            deleteContentRange: {
              range: {
                startIndex: fake.text("doc").indexOf(beta!) + 1,
                endIndex: fake.text("doc").indexOf(beta!) + 1 + beta!.length,
              },
            },
          },
          {
            insertText: {
              location: { index: fake.text("doc").indexOf(beta!) + 1 },
              text: `google ${keep}`,
            },
          },
        ]);
        const conflicted = yield* drive.syncNow(target);
        assert.strictEqual(conflicted.link?.state, "conflict");
        const [conflict] = (yield* drive.listConflicts(target)).conflicts;
        assert.deepStrictEqual(
          [conflict!.spaces?.text, conflict!.google?.text],
          [`spaces ${keep}`, `google ${keep}`],
        );
        const resolved = yield* drive.resolveConflict({
          ...target,
          conflictId: conflict!.conflictId,
          keep,
        });
        assert.strictEqual(resolved.link?.state, "synced");
        assert.strictEqual((yield* pageText(pageId))[1], `${keep} ${keep}`);
        assert.include(fake.text("doc"), `\n${keep} ${keep}\n`);
      }
    }),
  );
});

it.effect("converges when the Doc moves on mid-write or the write's answer is lost", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  return harness(
    fake,
    Effect.gen(function* () {
      const drive = yield* DriveService.SpacesDrive;
      const { pageId, target } = yield* linkDoc(fake);
      const both = Effect.gen(function* () {
        return [fake.text("doc"), yield* pageText(pageId)] as const;
      });

      // Someone types in Google between the read and the write.
      yield* editPage(pageId, "Alpha", "Alpha 2");
      fake.fail({ match: ":batchUpdate", before: () => void editDoc(fake, "Gamma", "new ") });
      yield* drive.syncNow(target);
      assert.deepStrictEqual(yield* both, [
        "Alpha 2\nBeta\nnew Gamma\n",
        ["Alpha 2", "Beta", "new Gamma"],
      ]);

      // The Doc takes the write but the answer never arrives, with a Doc edit still to pull.
      yield* editPage(pageId, "Beta", "Beta 2");
      editDoc(fake, "new Gamma", "very ");
      const before = writes(fake);
      fake.fail({ match: ":batchUpdate", status: 0, afterApply: true });
      assert.strictEqual((yield* Effect.flip(drive.syncNow(target)))._tag, "SpaceDriveError");
      assert.deepStrictEqual(yield* pageText(pageId), ["Alpha 2", "Beta 2", "new Gamma"]);
      // More typing in what was written must not read as a clash with Google.
      yield* editPage(pageId, "Beta 2", "Beta 2 and more");
      assert.strictEqual((yield* drive.syncNow(target)).link?.state, "synced");
      assert.strictEqual(writes(fake), before + 2);
      assert.deepStrictEqual(yield* both, [
        "Alpha 2\nBeta 2 and more\nvery new Gamma\n",
        ["Alpha 2", "Beta 2 and more", "very new Gamma"],
      ]);

      // The write lands with a 503, so the client's own retry of it is refused.
      yield* editPage(pageId, "Alpha 2", "Alpha 3");
      fake.fail({ match: ":batchUpdate", status: 503, afterApply: true });
      fake.fail({ match: ":batchUpdate", before: () => void editDoc(fake, "Alpha 3", "so ") });
      const syncing = yield* Effect.forkChild(drive.syncNow(target));
      yield* advanceUntil(Fiber.join(syncing), "10 seconds");
      yield* drive.syncNow(target);
      assert.deepStrictEqual((yield* drive.listConflicts(target)).conflicts, []);
      assert.deepStrictEqual(yield* pageText(pageId), [
        "so Alpha 3",
        "Beta 2 and more",
        "very new Gamma",
      ]);
    }),
  );
});

it.effect("keeps page changes whose Doc write never arrived, and sends nothing twice", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  return harness(
    fake,
    Effect.gen(function* () {
      const drive = yield* DriveService.SpacesDrive;
      const spaces = yield* SpacesService.SpacesService;
      const { pageId, target } = yield* linkDoc(fake);
      /** Puts a paragraph at `order`, adding it when `text` is given or moving the one reading it. */
      const put = Effect.fnUntraced(function* (order: string, text: string, add: boolean) {
        const { page, blocks } = yield* readBlocks(pageId);
        const { mutationAdmission } = yield* spaces.getPage({ ...env, pageId });
        const old = blocks.find((item) => textOf(item) === text);
        yield* spaces.applyBlockBatch({
          ...env,
          receiptEpoch: mutationAdmission.epoch,
          mutationId: `put-${page.revision}`,
          pageId,
          baseRevision: page.revision,
          generation: 0,
          mutations: [
            add
              ? {
                  kind: "insert",
                  block: {
                    id: C.SpaceBlockId.make(`added-${page.revision}`),
                    parentId: null,
                    order: order.padEnd(32, "0"),
                    version: 1,
                    type: "paragraph",
                    content: { runs: text === "" ? [] : [{ text, marks: [] }] },
                  },
                }
              : { kind: "replace", block: { ...old!, order: order.padEnd(32, "0") } },
          ],
        });
      });
      /** A write Google refuses, then someone presses Enter at the end of the Doc. */
      const lose = Effect.gen(function* () {
        fake.fail({ match: ":batchUpdate", status: 400 });
        yield* Effect.flip(drive.syncNow(target));
        const end = fake.text("doc").length;
        fake.edit("doc", [{ insertText: { location: { index: end }, text: "\n" } }]);
        yield* drive.syncNow(target);
      });
      const written = Effect.map(pageText(pageId), (lines) => lines.filter((line) => line !== ""));

      yield* put("f1", "", true);
      yield* put("f2", "New writing", true);
      yield* lose;
      assert.deepStrictEqual(yield* written, ["Alpha", "Beta", "Gamma", "New writing"]);
      assert.include(fake.text("doc"), "New writing");

      yield* put("00", "Gamma", false);
      yield* lose;
      const moved = ["Gamma", "Alpha", "Beta", "New writing"];
      assert.deepStrictEqual(yield* written, moved);

      // The write lands, its answer is lost and the new line is edited before the next cycle.
      yield* put("f3", "Last words", true);
      fake.fail({ match: ":batchUpdate", status: 0, afterApply: true });
      yield* Effect.flip(drive.syncNow(target));
      editDoc(fake, "Last words", "Edited: ");
      yield* drive.syncNow(target);
      assert.deepStrictEqual(yield* written, [...moved, "Edited: Last words"]);
      assert.strictEqual(fake.text("doc").split("Last words").length, 2);
    }),
  );
});

it.effect("does not add a Doc image twice after a crash before the base was saved", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  fake.addImage(IMAGE_URI, PNG);
  return harness(
    fake,
    Effect.gen(function* () {
      const drive = yield* DriveService.SpacesDrive;
      const spaces = yield* SpacesService.SpacesService;
      const { pageId, target } = yield* linkDoc(fake);
      const sql = yield* spaces.database;
      const images = Effect.map(readBlocks(pageId), ({ blocks }) =>
        blocks.filter((block) => block.type === "image").map((block) => block.id),
      );

      // The page write lands and saving the base fails, as a crash between them would.
      yield* sql`CREATE TRIGGER crash BEFORE UPDATE OF revision_id ON spaces_drive_links
        BEGIN SELECT RAISE(ABORT, 'crash'); END`;
      fake.addDocument("doc", "Notes", [
        "Alpha",
        "Beta",
        "Gamma",
        { image: { objectId: "image-1", contentUri: IMAGE_URI } },
      ]);
      yield* Effect.flip(drive.syncNow(target));
      const added = yield* images;
      assert.lengthOf(added, 1);

      yield* sql`DROP TRIGGER crash`;
      assert.strictEqual((yield* drive.syncNow(target)).link?.state, "synced");
      assert.deepStrictEqual(yield* images, added);

      // Typing on the image's line must not take the image off the page.
      const end = fake.text("doc").length;
      fake.edit("doc", [{ insertText: { location: { index: end }, text: " Figure 1" } }]);
      assert.strictEqual((yield* drive.syncNow(target)).link?.state, "synced");
      assert.deepStrictEqual(yield* images, added);
      assert.include(yield* pageText(pageId), " Figure 1");
    }),
  );
});

it.effect("keeps the order when the Doc only changes how list items nest", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  return harness(
    fake,
    Effect.gen(function* () {
      const drive = yield* DriveService.SpacesDrive;
      yield* drive.configureApp({
        ...env,
        clientId: fake.app.clientId,
        clientSecret: fake.app.clientSecret,
      });
      const item = (text: string, level: number) => ({
        runs: [text],
        bullet: { kind: "bulleted" as const, level },
      });
      fake.addDocument("doc", "Notes", [
        item("Groceries", 0),
        item("milk", 1),
        item("eggs", 1),
        item("bread", 1),
      ]);
      const pageId = (yield* runImport(fake, ["doc"])).results[0]!.pageId!;
      const target = { ...env, pageId };
      /** The page in reading order, indented by nesting. */
      const outline = Effect.map(readBlocks(pageId), ({ blocks }) => {
        const under = (parent: C.SpaceBlockId | null, indent: string): Array<string> =>
          blocks
            .filter((block) => block.parentId === parent)
            .sort((a, b) => (a.order < b.order ? -1 : 1))
            .flatMap((block) => [indent + textOf(block), ...under(block.id, `${indent}  `)]);
        return under(null, "");
      });
      const range = (text: string) => {
        const startIndex = fake.text("doc").indexOf(text) + 1;
        return { startIndex, endIndex: startIndex + text.length };
      };
      const sync = Effect.fnUntraced(function* () {
        yield* drive.syncNow(target);
        // A second round must find nothing to push back to the Doc.
        yield* drive.syncNow(target);
        assert.strictEqual(writes(fake), 0);
        return yield* outline;
      });

      // Shift+Tab on the first sub-item: the ones after it are now under it.
      fake.edit("doc", [
        { deleteParagraphBullets: { range: range("milk") } },
        { createParagraphBullets: { range: range("milk"), bulletPreset: "BULLET_DISC" } },
      ]);
      assert.deepStrictEqual(yield* sync(), ["Groceries", "milk", "  eggs", "  bread"]);

      // A plain line typed between an item and what is nested under it.
      const at = range("eggs").startIndex;
      fake.edit("doc", [{ insertText: { location: { index: at }, text: "Note\n" } }]);
      fake.edit("doc", [{ deleteParagraphBullets: { range: range("Note") } }]);
      assert.deepStrictEqual(yield* sync(), ["Groceries", "milk", "Note", "eggs", "bread"]);
    }),
  );
});

it.effect("keeps an indent made on the page to a Doc list that starts indented", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  return harness(
    fake,
    Effect.gen(function* () {
      const drive = yield* DriveService.SpacesDrive;
      const spaces = yield* SpacesService.SpacesService;
      yield* drive.configureApp({
        ...env,
        clientId: fake.app.clientId,
        clientSecret: fake.app.clientSecret,
      });
      const item = (text: string) => ({
        runs: [text],
        bullet: { kind: "bulleted" as const, level: 1 },
      });
      fake.addDocument("doc", "Notes", [item("one"), item("two")]);
      const pageId = (yield* runImport(fake, ["doc"])).results[0]!.pageId!;
      const target = { ...env, pageId };
      yield* drive.syncNow(target);

      const { page, blocks } = yield* readBlocks(pageId);
      const { mutationAdmission } = yield* spaces.getPage({ ...env, pageId });
      const [one, two] = ["one", "two"].map((text) => blocks.find((b) => textOf(b) === text)!);
      yield* spaces.applyBlockBatch({
        ...env,
        receiptEpoch: mutationAdmission.epoch,
        mutationId: `indent-${page.revision}`,
        pageId,
        baseRevision: page.revision,
        generation: 0,
        mutations: [{ kind: "replace", block: { ...two!, parentId: one!.id } }],
      });
      yield* drive.syncNow(target);
      // A second round is where the Doc's levels are read back.
      yield* drive.syncNow(target);
      const after = (yield* readBlocks(pageId)).blocks;
      assert.strictEqual(after.find((b) => textOf(b) === "two")!.parentId, one!.id);
    }),
  );
});

it.effect("adds no blank lines around tables or where a trailing bullet was", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  return harness(
    fake,
    Effect.gen(function* () {
      const drive = yield* DriveService.SpacesDrive;
      const spaces = yield* SpacesService.SpacesService;
      yield* drive.configureApp({
        ...env,
        clientId: fake.app.clientId,
        clientSecret: fake.app.clientSecret,
      });
      fake.addDocument("doc", "Notes", [
        "Intro",
        { table: [["a"]] },
        "Outro",
        { runs: ["Last"], bullet: { kind: "bulleted" } },
      ]);
      const pageId = (yield* runImport(fake, ["doc"])).results[0]!.pageId!;
      const target = { ...env, pageId };
      const shape = Effect.map(readBlocks(pageId), ({ blocks }) =>
        blocks.map((block) =>
          block.type === "table"
            ? `${(block.content as { rows: ReadonlyArray<unknown> }).rows.length} rows`
            : textOf(block),
        ),
      );
      /** Rewrites the table with `rows` and drops the other blocks reading `without`. */
      const edit = Effect.fnUntraced(function* (rows: ReadonlyArray<string>, last: boolean) {
        const { page, blocks } = yield* readBlocks(pageId);
        const { mutationAdmission } = yield* spaces.getPage({ ...env, pageId });
        const table = blocks.find((block) => block.type === "table")!;
        yield* spaces.applyBlockBatch({
          ...env,
          receiptEpoch: mutationAdmission.epoch,
          mutationId: `table-${page.revision}`,
          pageId,
          baseRevision: page.revision,
          generation: 0,
          mutations: [
            {
              kind: "replace",
              block: {
                ...table,
                order: last ? "f".repeat(32) : table.order,
                content: {
                  headerRow: false,
                  rows: rows.map((text) => [[{ text, marks: [] }]]),
                },
              } as C.SpaceBlock,
            },
          ],
        });
      });
      const settle = drive.syncNow(target).pipe(Effect.andThen(drive.syncNow(target)));

      yield* editPage(pageId, "Last", null);
      yield* edit(["a", "b"], false);
      yield* settle;
      assert.deepStrictEqual(yield* shape, ["Intro", "2 rows", "Outro"]);

      // Moving the table and growing it at once still makes a batch Google accepts.
      yield* edit(["a", "b", "c"], true);
      assert.strictEqual((yield* settle).link?.state, "synced");
      assert.deepStrictEqual(yield* shape, ["Intro", "Outro", "3 rows"]);
    }),
  );
});

it.effect("adds no blank line or bullet around a table written with a line after it", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  return harness(
    fake,
    Effect.gen(function* () {
      const drive = yield* DriveService.SpacesDrive;
      const spaces = yield* SpacesService.SpacesService;
      yield* drive.configureApp({
        ...env,
        clientId: fake.app.clientId,
        clientSecret: fake.app.clientSecret,
      });
      fake.addDocument("doc", "Notes", [{ runs: ["Only"], bullet: { kind: "bulleted" } }]);
      const pageId = (yield* runImport(fake, ["doc"])).results[0]!.pageId!;
      const target = { ...env, pageId };
      yield* drive.syncNow(target);

      /** Writes a table and a line in one cycle, keeping what is there or replacing all of it. */
      const write = Effect.fnUntraced(function* (tableFirst: boolean, keep: boolean, tables = 1) {
        const [tableAt, lineAt] = tableFirst ? ["d", "e"] : ["e", "d"];
        const line = tableFirst ? "one" : "two";
        const { page, blocks } = yield* readBlocks(pageId);
        const { mutationAdmission } = yield* spaces.getPage({ ...env, pageId });
        const block = (id: string, order: string, type: string, content: unknown) =>
          ({
            id: C.SpaceBlockId.make(`${id}-${page.revision}`),
            parentId: null,
            order: order.padEnd(32, order[0]),
            version: 1,
            type,
            content,
          }) as C.SpaceBlock;
        yield* spaces.applyBlockBatch({
          ...env,
          receiptEpoch: mutationAdmission.epoch,
          mutationId: `replace-${page.revision}`,
          pageId,
          baseRevision: page.revision,
          generation: 0,
          mutations: [
            ...(keep ? [] : blocks.map((old) => ({ kind: "delete" as const, blockId: old.id }))),
            ...Array.from({ length: tables }, (_, index) => ({
              kind: "insert" as const,
              block: block(`table${index}`, `${tableAt}${index}`, "table", {
                headerRow: false,
                rows: [[[{ text: `${line} ${index}`, marks: [] }]]],
              }),
            })),
            {
              kind: "insert",
              block: block("line", lineAt!, "paragraph", { runs: [{ text: line, marks: [] }] }),
            },
          ],
        });
        // Replacing most of a page is held until the deletions are confirmed.
        if ((yield* drive.syncNow(target)).link?.pauseReason === "mass_deletion")
          yield* drive.resume({ ...target, confirmDeletions: true });
        assert.strictEqual((yield* drive.syncNow(target)).link?.state, "synced");
        return (yield* readBlocks(pageId)).blocks.map((b) => b.type);
      });

      // Two tables and a line written together at the end of the Doc.
      assert.deepStrictEqual(yield* write(true, true, 2), [
        "bulleted_item",
        "table",
        "table",
        "paragraph",
      ]);
      // The line that replaces a bullet goes above the table, so the kept line lands under it.
      assert.deepStrictEqual(yield* write(false, false), ["paragraph", "table"]);
    }),
  );
});

it.effect("keeps a list level when the line that restarted the list is deleted", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  return harness(
    fake,
    Effect.gen(function* () {
      const drive = yield* DriveService.SpacesDrive;
      yield* drive.configureApp({
        ...env,
        clientId: fake.app.clientId,
        clientSecret: fake.app.clientSecret,
      });
      const item = (text: string, level: number) => ({
        runs: [text],
        bullet: { kind: "bulleted" as const, level },
      });
      // After a plain line an indented item reads as top level.
      fake.addDocument("doc", "Notes", [item("one", 0), "between", item("two", 1)]);
      const pageId = (yield* runImport(fake, ["doc"])).results[0]!.pageId!;
      const target = { ...env, pageId };
      yield* drive.syncNow(target);

      yield* editPage(pageId, "between", null);
      yield* drive.syncNow(target);
      yield* drive.syncNow(target);
      const { blocks } = yield* readBlocks(pageId);
      assert.deepStrictEqual(
        blocks.map((block) => [textOf(block), block.parentId]),
        [
          ["one", null],
          ["two", null],
        ],
      );
    }),
  );
});

it.effect("asks before a deletion that would take most of a side", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  return harness(
    fake,
    Effect.gen(function* () {
      const drive = yield* DriveService.SpacesDrive;
      const { pageId, target } = yield* linkDoc(fake);
      fake.edit("doc", [{ deleteContentRange: { range: { startIndex: 1, endIndex: 12 } } }]);
      const stopped = yield* drive.syncNow(target);
      assert.deepStrictEqual(
        [stopped.link?.pauseReason, stopped.link?.guard],
        ["mass_deletion", { side: "spaces", deleted: 2, total: 3 }],
      );
      assert.strictEqual((yield* drive.resume(target)).link?.pauseReason, "mass_deletion");
      assert.lengthOf(yield* pageText(pageId), 3);
      // More goes while it waits: what was shown no longer covers it.
      fake.edit("doc", [{ deleteContentRange: { range: { startIndex: 1, endIndex: 6 } } }]);
      const again = yield* drive.resume({ ...target, confirmDeletions: true });
      assert.deepStrictEqual(again.link?.guard, { side: "spaces", deleted: 3, total: 3 });
      assert.lengthOf(yield* pageText(pageId), 3);
      const resumed = yield* drive.resume({ ...target, confirmDeletions: true });
      assert.strictEqual(resumed.link?.state, "synced");
      assert.deepStrictEqual(yield* pageText(pageId), []);
    }),
  );
});

it.effect("pauses on a trashed Doc or page without touching the other side", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  return harness(
    fake,
    Effect.gen(function* () {
      const drive = yield* DriveService.SpacesDrive;
      const spaces = yield* SpacesService.SpacesService;
      const { pageId, target } = yield* linkDoc(fake);
      const library = yield* spaces.listSpaces(env);
      const common = { ...env, receiptEpoch: library.mutationAdmission.epoch };

      fake.trash("doc");
      assert.strictEqual((yield* drive.syncNow(target)).link?.pauseReason, "doc_trashed");
      assert.lengthOf(yield* pageText(pageId), 3);
      fake.trash("doc", false);
      assert.strictEqual((yield* drive.resume(target)).link?.state, "synced");

      yield* spaces.trashPage(yield* recoveryIntent(spaces, common, pageId, "trash", "trash"));
      assert.strictEqual((yield* drive.syncNow(target)).link?.pauseReason, "page_trashed");
      assert.strictEqual(fake.text("doc"), "Alpha\nBeta\nGamma\n");
      yield* spaces.restorePage(
        yield* recoveryIntent(spaces, common, pageId, "restore", "restore"),
      );
      assert.strictEqual((yield* drive.syncNow(target)).link?.state, "synced");

      assert.isNull((yield* drive.stop(target)).link);
      assert.lengthOf(yield* pageText(pageId), 3);
    }),
  );
});

it.effect("asks to reconnect when Google drops the grant, and carries on afterwards", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  return harness(
    fake,
    Effect.gen(function* () {
      const drive = yield* DriveService.SpacesDrive;
      const { pageId, accountId, target } = yield* linkDoc(fake);
      fake.revokeGrants();
      yield* editPage(pageId, "Alpha", "Alpha offline");
      assert.strictEqual((yield* drive.syncNow(target)).link?.state, "reconnect");
      assert.isTrue((yield* drive.status(env)).accounts[0]!.needsReconnect);
      // Someone who may only import can still sign the same account in again.
      yield* runImport(fake, [], accountId, false);
      yield* drive.syncNow(target);
      assert.include(fake.text("doc"), "Alpha offline");

      yield* drive.disconnectAccount({ ...env, accountId });
      assert.strictEqual((yield* drive.syncNow(target)).link?.pauseReason, "account_disconnected");

      yield* runImport(fake, [], accountId);
      assert.strictEqual((yield* drive.syncNow(target)).link?.state, "synced");

      // A page the user paused stays paused through the same round trip.
      yield* drive.pause(target);
      yield* drive.disconnectAccount({ ...env, accountId });
      yield* editPage(pageId, "Alpha offline", "Alpha draft");
      yield* runImport(fake, [], accountId);
      assert.strictEqual((yield* drive.syncNow(target)).link?.pauseReason, "user");
      assert.notInclude(fake.text("doc"), "draft");
    }),
  );
});

it.effect("syncs on its own after typing stops and by polling, and not at all when off", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  return harness(
    fake,
    Effect.gen(function* () {
      const drive = yield* DriveService.SpacesDrive;
      const spaces = yield* SpacesService.SpacesService;
      const settings = yield* Settings.ServerSettingsService;
      const { pageId, target } = yield* linkDoc(fake);
      /** Resolves when the next write to the Doc is sent. */
      const nextWrite = Effect.gen(function* () {
        const written = yield* Deferred.make<void>();
        fake.fail({
          match: ":batchUpdate",
          before: () => void Deferred.doneUnsafe(written, Effect.void),
        });
        return Deferred.await(written);
      });

      const typed = yield* nextWrite;
      yield* editPage(pageId, "Alpha", "Alpha typed");
      yield* advanceUntil(typed, "10 seconds");
      // Takes the link's lock, so the debounced cycle has finished.
      yield* drive.syncNow(target);
      assert.include(fake.text("doc"), "Alpha typed");

      editDoc(fake, "Gamma", "polled ");
      const pulled = yield* spaces.subscribePageChanges(env).pipe(
        Stream.filter((event) => event.type === "changed"),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* advanceUntil(Fiber.join(pulled), "30 seconds");
      assert.include(yield* pageText(pageId), "polled Gamma");
      yield* drive.syncNow(target);

      yield* settings.updateSettings({ googleDriveEnabled: false });
      assert.strictEqual((yield* Effect.flip(drive.syncNow(target)))._tag, "SpaceDriveError");
      const requests = fake.requests.length;
      yield* editPage(pageId, "Beta", "Beta while off");
      editDoc(fake, "Alpha typed", "Off ");
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(fake.requests.length, requests);
      assert.strictEqual((yield* spaces.getPage({ ...env, pageId })).page.id, pageId);

      const resumed = yield* nextWrite;
      yield* settings.updateSettings({ googleDriveEnabled: true });
      yield* resumed;
      yield* drive.syncNow(target);
      assert.include(fake.text("doc"), "Beta while off");
      assert.include(fake.text("doc"), "Off Alpha typed");
    }),
  );
});

/** Rewrites blocks the way the editor does, in one save. */
const changePage = Effect.fnUntraced(function* (
  pageId: C.SpacePageId,
  change: (blocks: ReadonlyArray<C.SpaceBlock>) => ReadonlyArray<C.SpaceBlockMutation>,
) {
  const spaces = yield* SpacesService.SpacesService;
  const { page, blocks } = yield* readBlocks(pageId);
  const { mutationAdmission } = yield* spaces.getPage({ ...env, pageId });
  yield* spaces.applyBlockBatch({
    ...env,
    receiptEpoch: mutationAdmission.epoch,
    mutationId: `change-${page.revision}`,
    pageId,
    baseRevision: page.revision,
    generation: 0,
    mutations: change(blocks),
  });
});

const docLines = (fake: FakeGoogle.FakeGoogle) => fake.text("doc").split("\n").slice(0, -1);

it.effect("drops a retyped line from the Doc and keeps one the page only nested", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  return harness(
    fake,
    Effect.gen(function* () {
      const drive = yield* DriveService.SpacesDrive;
      yield* drive.configureApp({
        ...env,
        clientId: fake.app.clientId,
        clientSecret: fake.app.clientSecret,
      });
      const item = (text: string, level: number) => ({
        runs: [text],
        bullet: { kind: "bulleted" as const, level },
      });
      fake.addDocument("doc", "Notes", [
        "intro",
        "secret",
        item("parent", 0),
        item("child", 1),
        "tail",
      ]);
      const pageId = (yield* runImport(fake, ["doc"])).results[0]!.pageId!;
      const target = { ...env, pageId };
      yield* drive.syncNow(target);
      const retype = (from: string, type: string) =>
        changePage(pageId, (blocks) => {
          const block = blocks.find((item) => textOf(item) === from)!;
          const content = { runs: [{ text: from, marks: [] }] };
          return [{ kind: "replace", block: { ...block, type, content } as C.SpaceBlock }];
        });

      yield* retype("secret", "quote");
      yield* drive.syncNow(target);
      assert.deepStrictEqual(docLines(fake), ["intro", "parent", "child", "tail"]);

      // A plain line under a list item stops syncing, and keeps its place in the Doc.
      yield* retype("child", "paragraph");
      yield* drive.syncNow(target);
      yield* changePage(pageId, (blocks) => {
        const [parent, tail] = ["parent", "tail"].map((text) =>
          blocks.find((block) => textOf(block) === text)!,
        );
        const middle = (BigInt(`0x${parent!.order}`) + BigInt(`0x${tail!.order}`)) / 2n;
        return [
          {
            kind: "insert",
            block: {
              id: C.SpaceBlockId.make("after"),
              parentId: null,
              order: middle.toString(16).padStart(32, "0"),
              version: 1,
              type: "paragraph",
              content: { runs: [{ text: "after", marks: [] }] },
            } as C.SpaceBlock,
          },
        ];
      });
      yield* drive.syncNow(target);
      assert.deepStrictEqual(docLines(fake), ["intro", "parent", "child", "after", "tail"]);

      // Once the Doc changes that line it comes back to the page, beside the nested block.
      editDoc(fake, "child", "their ");
      assert.strictEqual((yield* drive.syncNow(target)).link?.state, "synced");
      yield* drive.syncNow(target);
      assert.sameMembers(yield* pageText(pageId), [
        "intro",
        "secret",
        "parent",
        "child",
        "their child",
        "after",
        "tail",
      ]);
      assert.deepStrictEqual(docLines(fake), ["intro", "parent", "their child", "after", "tail"]);
    }),
  );
});

it.effect("keeps a title style when the line is moved on the page", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  return harness(
    fake,
    Effect.gen(function* () {
      const drive = yield* DriveService.SpacesDrive;
      yield* drive.configureApp({
        ...env,
        clientId: fake.app.clientId,
        clientSecret: fake.app.clientSecret,
      });
      fake.addDocument("doc", "Notes", [
        { runs: ["Quarterly report"], namedStyleType: "TITLE" },
        "one",
        "two",
        "three",
      ]);
      const pageId = (yield* runImport(fake, ["doc"])).results[0]!.pageId!;
      const target = { ...env, pageId };
      yield* drive.syncNow(target);
      yield* changePage(pageId, (blocks) => {
        const title = blocks.find((block) => textOf(block) === "Quarterly report")!;
        return [{ kind: "replace", block: { ...title, order: "f".repeat(32) } }];
      });
      yield* drive.syncNow(target);
      assert.deepStrictEqual(
        fake
          .document("doc")
          .body.content.flatMap(({ paragraph }) =>
            paragraph
              ? [
                  [
                    paragraph.elements?.map((element) => element.textRun?.content).join(""),
                    paragraph.paragraphStyle?.namedStyleType,
                  ],
                ]
              : [],
          ),
        [
          ["one\n", "NORMAL_TEXT"],
          ["two\n", "NORMAL_TEXT"],
          ["three\n", "NORMAL_TEXT"],
          ["Quarterly report\n", "TITLE"],
        ],
      );
    }),
  );
});
