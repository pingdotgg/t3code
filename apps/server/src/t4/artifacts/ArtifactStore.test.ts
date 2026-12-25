import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type Artifact, ArtifactId } from "@t3tools/contracts/artifacts";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import ArtifactsMigration from "../../persistence/T4Migrations/003_Artifacts.ts";
import ArtifactSharesMigration from "../../persistence/T4Migrations/004_ArtifactShares.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

const threadId = ThreadId.make("thread-a");
const from = {
  threadId,
  projectId: ProjectId.make("project-a"),
  author: "agent" as const,
};

const layerTest = ArtifactStore.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t4-artifacts-" })),
  Layer.provideMerge(
    Layer.effectDiscard(ArtifactsMigration.pipe(Effect.andThen(ArtifactSharesMigration))),
  ),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const makeFolder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // macOS keeps temp folders behind a link, and the store reports real paths.
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t4-artifact-" }));
  const write = (name: string, contents: string | Uint8Array) =>
    Effect.gen(function* () {
      const target = path.join(root, name);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* typeof contents === "string"
        ? fs.writeFileString(target, contents)
        : fs.writeFile(target, contents);
      return target;
    });
  return { root, write };
});

const publishFile = (input: {
  readonly path: string;
  readonly title?: string;
  readonly baseVersion?: number;
  readonly artifactId?: ArtifactId;
  readonly threadId?: ThreadId;
  readonly root?: string;
  readonly confined?: boolean;
}) =>
  Effect.flatMap(ArtifactStore.ArtifactStore, (store) =>
    store.publishFile({ root: undefined, confined: false, ...from, ...input }),
  );

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

describe("ArtifactStore", () => {
  it.effect("keeps the file after the agent's folder is cleaned up", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const store = yield* ArtifactStore.ArtifactStore;
      const folder = yield* makeFolder;
      const { artifact } = yield* publishFile({
        path: yield* folder.write("q1-proposal.md", "# Q1 proposal"),
      });
      yield* fs.remove(folder.root, { recursive: true });

      assert.strictEqual(artifact.title, "q1 proposal");
      assert.strictEqual(artifact.latest.mimeType, "text/markdown");
      assert.strictEqual(yield* store.readText(artifact.latest), "# Q1 proposal");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("adds a version when the same thread publishes the same file again", () =>
    Effect.gen(function* () {
      const folder = yield* makeFolder;
      const path = yield* folder.write("plan.md", "one");
      const first = yield* publishFile({ path, title: "Plan" });
      const same = yield* publishFile({ path, title: "Plan" });
      yield* folder.write("plan.md", "two");
      const second = yield* publishFile({ path, title: "Plan, revised" });
      const elsewhere = yield* publishFile({ path, threadId: ThreadId.make("thread-b") });

      assert.deepStrictEqual(
        [first.outcome, same.outcome, second.outcome, elsewhere.outcome],
        ["created", "unchanged", "updated", "created"],
      );
      assert.strictEqual(second.artifact.id, first.artifact.id);
      assert.strictEqual(second.artifact.title, "Plan, revised");
      assert.deepStrictEqual(
        second.artifact.versions.map((version) => version.version),
        [2, 1],
      );
      assert.notStrictEqual(elsewhere.artifact.id, first.artifact.id);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("refuses to publish over the user's edit until the agent has seen it", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const folder = yield* makeFolder;
      const path = yield* folder.write("letter.md", "Dear Sam");
      const { artifact } = yield* publishFile({ path });
      const edited = yield* store.save({
        artifactId: artifact.id,
        baseAttachmentId: artifact.latest.attachmentId,
        content: "Dear Samantha",
      });
      assert.strictEqual(edited.latest.author, "user");

      yield* folder.write("letter.md", "Dear Sam, regards");
      const refused = yield* Effect.flip(publishFile({ path }));
      assert.strictEqual(refused.reason, "conflict");
      assert.include(refused.message, "baseVersion 2");
      assert.strictEqual(
        yield* store.readText((yield* store.get(artifact.id)).latest),
        "Dear Samantha",
      );

      const merged = yield* publishFile({ path, baseVersion: 2 });
      assert.strictEqual(merged.artifact.latest.version, 3);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("refuses an edit that started from an older version", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const folder = yield* makeFolder;
      const path = yield* folder.write("notes.md", "one");
      const { artifact } = yield* publishFile({ path });
      yield* folder.write("notes.md", "two");
      const newer = yield* publishFile({ path });
      const save = (base: Artifact) =>
        store.save({
          artifactId: artifact.id,
          baseAttachmentId: base.latest.attachmentId,
          content: "mine",
        });

      const refused = yield* Effect.flip(save(artifact));
      assert.strictEqual(refused.reason, "conflict");
      assert.strictEqual(refused.newest?.version, 2);
      assert.strictEqual((yield* save(newer.artifact)).latest.version, 3);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps one round of editing in one version until an agent has read it", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const folder = yield* makeFolder;
      const { artifact } = yield* publishFile({ path: yield* folder.write("a.md", "agent") });
      const type = (base: Artifact, editId: string, content: string) =>
        store.save({
          artifactId: artifact.id,
          baseAttachmentId: base.latest.attachmentId,
          editId,
          content,
        });
      const history = (from: Artifact) =>
        Effect.forEach(from.versions, (version) => store.readText(version));

      const first = yield* type(artifact, "one", "D");
      const second = yield* type(first, "one", "Dear");
      assert.deepStrictEqual(yield* history(second), ["Dear", "agent"]);
      assert.isNull(
        resolveAttachmentPathById({ attachmentsDir, attachmentId: first.latest.attachmentId }),
      );
      // The answer to the second save never arrived, so the client is still on the first.
      const resent = yield* type(first, "one", "Dear Sam");
      assert.deepStrictEqual(yield* history(resent), ["Dear Sam", "agent"]);

      const read = yield* store.endEdit(artifact.id);
      const later = yield* type(read, "one", "Dear Samantha");
      assert.deepStrictEqual(yield* history(later), ["Dear Samantha", "Dear Sam", "agent"]);
      const elsewhere = yield* type(later, "two", "Hello");
      assert.lengthOf(elsewhere.versions, 4);
      assert.strictEqual((yield* Effect.flip(type(later, "one", "x"))).reason, "conflict");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("restores an old version without losing the ones after it", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const folder = yield* makeFolder;
      const path = yield* folder.write("page.txt", "first");
      const { artifact } = yield* publishFile({ path });
      yield* folder.write("page.txt", "second");
      yield* publishFile({ path });

      const restored = yield* store.restore({ artifactId: artifact.id, version: 1 });
      assert.deepStrictEqual(
        restored.versions.map(({ version, author }) => [version, author]),
        [
          [3, "user"],
          [2, "agent"],
          [1, "agent"],
        ],
      );
      assert.strictEqual(yield* store.readText(restored.latest), "first");
      assert.strictEqual(yield* store.readText(restored.versions[1]!), "second");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("takes an edited file from an upload, but only one that is still pending", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const store = yield* ArtifactStore.ArtifactStore;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const folder = yield* makeFolder;
      const { artifact } = yield* publishFile({ path: yield* folder.write("offer.docx", PNG) });
      const upload = (id: string, extension: string) =>
        fs
          .writeFileString(path.join(attachmentsDir, `${id}.${extension}`), "edited")
          .pipe(Effect.as(id));
      const uuid = "0b6c5f0e-6a55-4d0e-9d43-0d0f5a0f9b11";
      const save = (uploadId: string) =>
        store.save({
          artifactId: artifact.id,
          baseAttachmentId: artifact.latest.attachmentId,
          uploadId,
        });

      const chatFile = yield* upload(`thread-a-${uuid}-docx`, "docx");
      assert.strictEqual((yield* Effect.flip(save(chatFile))).reason, "invalid");
      const wrongType = yield* upload(`pending-${uuid}-pdf`, "pdf");
      assert.include((yield* Effect.flip(save(wrongType))).message, ".docx");

      const saved = yield* save(yield* upload(`pending-${uuid}-docx`, "docx"));
      assert.strictEqual(saved.latest.version, 2);
      assert.strictEqual(saved.latest.author, "user");
      assert.strictEqual(yield* store.readText(saved.latest), "edited");
      assert.isFalse(yield* fs.exists(path.join(attachmentsDir, `pending-${uuid}-docx.docx`)));
      assert.isTrue(yield* fs.exists(path.join(attachmentsDir, `${chatFile}.docx`)));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("deletes every version's file", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const folder = yield* makeFolder;
      const path = yield* folder.write("a.md", "one");
      const { artifact } = yield* publishFile({ path });
      yield* folder.write("a.md", "two");
      yield* publishFile({ path });
      const { versions } = yield* store.restore({ artifactId: artifact.id, version: 1 });

      assert.isTrue(yield* store.remove(artifact.id));
      assert.isFalse(yield* store.remove(artifact.id));
      for (const { attachmentId } of versions) {
        assert.isNull(resolveAttachmentPathById({ attachmentsDir, attachmentId }));
      }
      assert.deepStrictEqual((yield* store.list({})).artifacts, []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("pages through the library without repeating or skipping, and searches it", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const folder = yield* makeFolder;
      const titles = ["Alpha", "Beta", "100% done", "Gamma", "Delta"];
      for (const [index, title] of titles.entries()) {
        yield* publishFile({ path: yield* folder.write(`${index}.md`, title), title });
      }
      const seen: Array<string> = [];
      let cursor: string | null | undefined;
      do {
        const page = yield* store.list({ limit: 2, ...(cursor ? { cursor } : {}) });
        seen.push(...page.artifacts.map((artifact) => artifact.title));
        cursor = page.nextCursor;
      } while (cursor);
      assert.sameMembers(seen, titles);
      assert.lengthOf(seen, titles.length);

      const found = yield* store.list({ query: "0% d" });
      assert.deepStrictEqual(
        found.artifacts.map((artifact) => artifact.title),
        ["100% done"],
      );
      assert.lengthOf((yield* store.list({ query: "%" })).artifacts, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("tells connected clients what changed", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const folder = yield* makeFolder;
      const changes = yield* store.changes.pipe(
        Stream.take(3),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      const { artifact } = yield* publishFile({ path: yield* folder.write("a.md", "one") });
      yield* store.save({
        artifactId: artifact.id,
        baseAttachmentId: artifact.latest.attachmentId,
        content: "two",
      });
      yield* store.remove(artifact.id);
      assert.deepStrictEqual(
        (yield* Fiber.join(changes)).map((change) => [change.artifactId, change.kind]),
        [
          [artifact.id, "published"],
          [artifact.id, "edited"],
          [artifact.id, "removed"],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps an agent that asks before reading inside its own folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* makeFolder;
      const outside = yield* makeFolder;
      const secret = yield* outside.write("secret.md", "private");
      const linked = path.join(workspace.root, "notes.md");
      yield* fs.symlink(secret, linked);
      const hardLinked = path.join(workspace.root, "copy.md");
      yield* fs.link(secret, hardLinked);
      const own = yield* workspace.write("own.md", "mine");
      const confined = { root: workspace.root, confined: true };

      for (const target of [secret, linked, hardLinked]) {
        const refused = yield* Effect.flip(publishFile({ path: target, ...confined }));
        assert.strictEqual(refused.reason, "invalid", target);
      }
      assert.strictEqual((yield* publishFile({ path: own, ...confined })).outcome, "created");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("never copies the server's own secrets", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { secretsDir } = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(secretsDir, { recursive: true });
      const target = path.join(secretsDir, "signing.md");
      yield* fs.writeFileString(target, "key");
      const refused = yield* Effect.flip(publishFile({ path: target }));
      assert.strictEqual(refused.reason, "invalid");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("packs a page's local files into it and names the ones it cannot find", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const folder = yield* makeFolder;
      yield* folder.write("site/style.css", "body{background:url('img/bg.png')}");
      yield* folder.write("site/img/bg.png", PNG);
      yield* folder.write("site/app.js", "document.title = 'ok'");
      yield* folder.write("site/.env.js", "secret");
      const path = yield* folder.write(
        "site/index.html",
        [
          "<!doctype html>\r\n<html><head>",
          '<link rel="stylesheet" href="style.css">',
          '<link rel="stylesheet" href="https://cdn.example/x.css">',
          '</head><body style="background:url(img/bg.png)">',
          "<p>Kept   exactly &amp; as written</p>",
          "<img src='img/bg.png' alt=\"a\"><img src=gone.png>",
          '<script src="app.js"></script><script src=".env.js"></script>',
          '<a href="other.html">Other</a>',
          "</body></html>",
        ].join("\n"),
      );
      const { artifact, missing } = yield* publishFile({ path });
      const html = yield* store.readText(artifact.latest);
      const image = `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`;
      const style = `body{background:url("${image}")}`;

      assert.include(html, `<img src="${image}" alt="a">`);
      assert.include(html, `data:text/css;base64,${Buffer.from(style).toString("base64")}`);
      assert.include(html, "data:text/javascript;base64,");
      assert.include(html, `style="background:url(&quot;${image}&quot;)"`);
      assert.include(html, "<p>Kept   exactly &amp; as written</p>");
      assert.include(html, "https://cdn.example/x.css");
      assert.include(html, '<a href="other.html">');
      assert.isTrue(html.startsWith("<!doctype html>\r\n<html>"));
      assert.sameMembers([...missing], ["gone.png", ".env.js"]);
      assert.notInclude(html, Buffer.from("secret").toString("base64"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
