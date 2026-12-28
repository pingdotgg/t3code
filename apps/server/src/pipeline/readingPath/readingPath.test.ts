import { assert, describe, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ReadingTarget,
  ReadingVersion,
  TreeSpec,
} from "@t3tools/contracts/pipelineReadingPath";
import { VcsProcessSpawnError } from "@t3tools/contracts/vcs";
import {
  fileProgress,
  relations,
  statusOf,
  unreadFileQueue,
} from "@t3tools/shared/pipelineReadingPath";
import { formatReferenceToken, formatReferenceUri } from "@t3tools/shared/pipelineReferences";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { makeThread, threadCreatedEvent } from "../../../testkit/PersistenceFixtures.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { layerKnowledgeTest } from "../knowledge.testkit.ts";
import { buildReferencedObjectsContext } from "../references/context.ts";
import * as Links from "../references/links.ts";
import * as Registry from "../references/registry.ts";
import { buildVersion, digest } from "./diffBuilder.ts";
import * as ReadingPath from "./service.ts";
import { buildSlices } from "./sliceBuilder.ts";

const projectId = ProjectId.make("reading-path-project");
const timestamp = "2026-12-28T00:00:00.000Z";
const offline = Layer.succeed(VcsProcess.VcsProcess, {
  run: ({ operation, command, cwd }) =>
    Effect.fail(
      new VcsProcessSpawnError({
        operation,
        command,
        cwd,
        cause: new Error("Offline GitHub fixture"),
      }),
    ),
});
const layer = ReadingPath.layer.pipe(
  Layer.provideMerge(Projects.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provide(offline),
  Layer.provideMerge(layerKnowledgeTest),
);

const fixture = Effect.fn("ReadingPathTest.fixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* Projects.ProjectStoreV2;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "pipeline-reading-test-" }),
  );
  const workspaceRoot = path.join(root, "workspace");
  const repoPath = path.join(root, "service");
  const secondary = path.join(root, "client");
  const runIn = (cwd: string, ...args: string[]) =>
    git.execute({
      operation: "ReadingPathTest.git",
      cwd,
      args,
      env: { GIT_AUTHOR_DATE: timestamp, GIT_COMMITTER_DATE: timestamp },
    });
  const run = (...args: string[]) => runIn(repoPath, ...args);
  const write = (file: string, text: string) => fs.writeFileString(path.join(repoPath, file), text);
  const commit = (cwd: string, message: string) =>
    runIn(
      cwd,
      "-c",
      "user.name=Reading Path",
      "-c",
      "user.email=reading-path@example.test",
      "commit",
      "-m",
      message,
    );

  for (const folder of [workspaceRoot, repoPath, secondary]) yield* fs.makeDirectory(folder);
  for (const folder of [repoPath, secondary]) yield* runIn(folder, "init", "-b", "main");
  yield* projects.apply({
    aggregateKind: "project",
    aggregateId: projectId,
    sequence: 1,
    eventId: EventId.make("reading-path-project-created"),
    type: "project.created",
    occurredAt: timestamp,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      projectId,
      title: "Two repositories",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      trackedFolders: [
        { path: repoPath, name: "service" },
        { path: secondary, name: "client" },
      ],
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  });

  const writeCaller = (increment: number) =>
    write(
      "a.ts",
      'import { b as target } from "./b.ts";\nimport { bridge } from "./bridge.js";\n' +
        "export function a(value: number) {\n" +
        "  return target(value) + bridge(value) + " +
        increment +
        ";\n}\n",
    );
  yield* writeCaller(0);
  yield* write(
    "b.ts",
    "export function b(value: number) {\n  return value;\n}\n" +
      Array.from({ length: 12 }, (_, index) => "// unchanged " + index).join("\n") +
      "\n",
  );
  yield* write(
    "bridge.ts",
    'import * as math from "./b";\nexport const bridge = (value: number) => math.b(value);\n',
  );
  yield* write(
    "a.test.ts",
    'import { a } from "./a";\nexport function checkA() { return a(1) === 2; }\n',
  );
  yield* write("config.json", '{"enabled":false}\n');
  yield* run("add", ".");
  yield* commit(repoPath, "base");
  const baseSha = (yield* run("rev-parse", "HEAD")).stdout.trim();
  yield* run("switch", "-c", "feature");
  yield* writeCaller(1);
  yield* write(
    "b.ts",
    "export function b(value: number) {\n  return value * 2;\n}\n" +
      Array.from({ length: 12 }, (_, index) => "// unchanged " + index).join("\n") +
      "\n",
  );
  yield* write(
    "a.test.ts",
    'import { a } from "./a";\nexport function checkA() { return a(1) === 5; }\n',
  );
  yield* write("config.json", '{"enabled":true}\n');
  yield* fs.writeFile(path.join(repoPath, "asset.bin"), new Uint8Array([0, 14, 35]));
  yield* write("empty.json", "");
  yield* run("add", ".");
  yield* commit(repoPath, "feature");
  yield* fs.writeFileString(path.join(secondary, "widget.py"), "def widget():\n    return 1\n");
  yield* runIn(secondary, "add", ".");
  yield* commit(secondary, "client base");
  return { fs, path, root, repoPath, secondary, run, runIn, commit, writeCaller, baseSha };
});

function treeIds(trees: readonly TreeSpec[]): readonly string[] {
  return trees.flatMap((tree) => [tree.n, ...treeIds(tree.c)]);
}

function hunkOf(version: ReadingVersion, path: string) {
  const node = version.files.find((file) => file.path === path)?.nodeIds[0];
  if (!node) throw new Error("Missing hunk for " + path);
  return node;
}

describe("Pipeline Reading Path", () => {
  it.live("binds full documents and language navigation to one mounted checkout", () =>
    Effect.gen(function* () {
      const repo = yield* fixture();
      const service = yield* ReadingPath.ReadingPathService;
      const workspace = yield* service.workspace({ projectId, service: "service" });
      assert.equal(workspace.mergeBase, repo.baseSha);
      assert.equal(workspace.services.length, 2);
      const request = { projectId, snapshot: workspace.snapshot };
      const file = yield* service.document({ ...request, path: "b.ts" });
      assert.include(file.base, "return value;");
      assert.include(file.head, "return value * 2;");
      assert.include(file.head, "// unchanged 11");
      assert.equal(file.hunks[0]?.first, 2);
      const result = yield* service.inspect({
        ...request,
        path: "a.ts",
        operation: "definition",
        line: 4,
        column: 10,
      });
      assert.equal(result.engine, "TypeScript");
      assert.equal(result.definition?.path, "b.ts");
      assert.equal(result.definition?.line, 1);
      const usages = yield* service.inspect({
        ...request,
        path: "b.ts",
        operation: "references",
        line: 1,
        column: 17,
      });
      assert.isTrue(usages.references.some((hit) => hit.path === "a.ts"));
      const client = yield* service.workspace({ projectId, service: "client" });
      assert.isEmpty(client.changes);
      assert.isTrue(
        (yield* service.document({ ...request, path: "widget.py" }).pipe(Effect.result))._tag ===
          "Failure",
      );
      assert.isTrue(
        (yield* service
          .document({ ...request, projectId: ProjectId.make("other"), path: "a.ts" })
          .pipe(Effect.result))._tag === "Failure",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "follows aliased JSX and wrapped router calls through two unchanged service exports",
    () =>
      Effect.gen(function* () {
        const gap = Array.from({ length: 9 }, (_, i) => "    // unchanged " + i).join("\n");
        const page = "src/app/(admin)/permissions/page.tsx";
        const component = "src/features/components/perms/workbench/index.tsx";
        const service = "src/server/services/perms/index.ts";
        const router = "src/server/routers/perms.ts";
        const repository = "src/data/perms.ts";
        const files = (value: number) =>
          new Map([
            ["src/features/service.ts", 'export { permsService } from "./registry";'],
            ["src/features/registry.ts", 'export { permsService } from "~/server/services/perms";'],
            [
              component,
              `export const Workbench = memo(React.forwardRef((props, ref) => {
          return <div ref={ref}>{props.value + ${value}}</div>;
        }));`,
            ],
            [
              "src/helper.tsx",
              `import { Workbench } from "@/components/perms/workbench";
          export const _helper = () => <Workbench value={${value}} />;`,
            ],
            [
              page,
              `import { Workbench } from "@/components/perms/workbench";
          export default function PermsPage() {
            return <Workbench value={${value}} />;
          }`,
            ],
            [repository, `export function persist(n: number) { return n + ${value}; }`],
            [
              service,
              `import { persist } from "data/perms";
          export function createPermsService() {
            const save = async (n: number) => persist(n + ${value});
            return { save };
          }
          export const permsService = createPermsService();`,
            ],
            [
              router,
              `import { permsService } from "@/service";
          import { persist } from "legacy/perms";
          export function makePermsRouter(deps: typeof permsService) {
            return router({
              directory: adminStep.query(() => ${value === 1 ? "persist(1)" : "2"}),
${gap}
              save: adminStep.input(schema${value}).mutation(
                async ({input}) => deps.save(input)
              ),
            });
          }`,
            ],
            [
              "plugin.js",
              `function plugin(n) {
          n += ${value};
${gap}
          return n + ${value};
        }`,
            ],
          ]);
        const base = files(1);
        const head = files(2);
        const sources = (files: Map<string, string>) => ({
          paths: new Set(files.keys()),
          read: (path: string) => Effect.succeed(files.get(path) ?? null),
        });
        const changes = [...head]
          .filter(([path, text]) => base.get(path) !== text)
          .map(([path, text]) => ({
            path,
            status: "modified" as const,
            modes: "100644",
            base: { text: base.get(path)!, fingerprint: "base" },
            head: { text, fingerprint: "head" },
          }));
        base.set("jsconfig.json", '{"compilerOptions":{"paths":{"legacy/*":["./src/data/*"]}}}');
        head.set(
          "tsconfig.json",
          `{
          // Resolve @ from the feature root and bare imports from src.
          "compilerOptions": { "baseUrl": "./src", "paths": { "@/*": ["./features/*"], }, },
        }`,
        );
        const { version } = buildVersion(changes, "a".repeat(64), "base");
        const result = yield* buildSlices(version, changes, sources(base), sources(head));
        assert.deepEqual(
          result.slices.map((slice) => slice.name),
          ["A · perms.ts#makePermsRouter.save", "B · [permissions]/PermsPage"],
        );
        const labels = (trees: readonly TreeSpec[]) => trees.map(({ n }) => result.nodes[n]?.label);
        const [backend, frontend] = result.slices;
        assert.deepEqual(labels(backend!.roots), [
          "perms.ts#makePermsRouter.save",
          "perms.ts#makePermsRouter.directory",
        ]);
        assert.equal(backend!.roots[1]!.c[0]?.relation, "called-before");
        assert.equal(backend!.roots[0]!.c[0]?.relation, "calls");
        assert.deepEqual(labels(backend!.roots[0]!.c), ["[perms]/createPermsService.save"]);
        assert.deepEqual(labels(backend!.roots[0]!.c[0]!.c), ["perms.ts#persist"]);
        assert.deepEqual(labels(frontend!.roots), [
          "[permissions]/PermsPage",
          "helper.tsx#_helper",
        ]);
        assert.deepEqual(labels(frontend!.roots[0]!.c), ["[workbench]/Workbench"]);
        assert.deepEqual(
          result.outside.map(({ path, why }) => [path, why]),
          [
            ["plugin.js", "standalone"],
            ["plugin.js", "standalone"],
          ],
        );
        const ids = new Set([
          ...result.slices.flatMap(({ roots }) => treeIds(roots)),
          ...result.outside.map(({ id }) => id),
        ]);
        assert.sameMembers(
          [...ids],
          result.files.flatMap((file) => file.nodeIds),
        );
        const read = Object.fromEntries([...ids].map((id) => [id, result.nodes[id]!.rev]));
        assert.deepEqual(fileProgress(result, read), {
          total: changes.length,
          done: changes.length,
        });
        assert.deepEqual(unreadFileQueue(result, read), []);
      }),
  );

  it.live(
    "builds cross-file slices, accounts for every hunk, and preserves read marks across a new commit",
    () =>
      Effect.gen(function* () {
        const repo = yield* fixture();
        const service = yield* ReadingPath.ReadingPathService;
        const registry = yield* Registry.ReferenceRegistry;
        const links = yield* Links.ReferenceLinks;
        const target: ReadingTarget = {
          kind: "local",
          projectId,
          repoPath: repo.repoPath,
          headRef: "HEAD",
        };
        const first = yield* service.load(target);
        const version = first.version;
        assert.equal(first.baseRef, "main");
        assert.equal(version.baseSha, repo.baseSha);
        assert.isFalse(first.diffBehind);
        assert.match(first.targetKey, /^branch:service@.+:main\.\.feature@HEAD$/);

        const a = hunkOf(version, "a.ts");
        const b = hunkOf(version, "b.ts");
        const config = hunkOf(version, "config.json");
        const group = relations(version);
        const bridge = Object.entries(version.nodes).find(
          ([, node]) => node.label === "bridge.ts#bridge",
        )?.[0];
        assert.isDefined(bridge);
        assert.equal(version.nodes[bridge!]?.change, "context");
        assert.include([...(group.children.get(a) ?? [])], b);
        assert.include([...(group.children.get(a) ?? [])], bridge);
        assert.include([...(group.children.get(bridge!) ?? [])], b);
        assert.include(version.slices[0]?.tests ?? [], "a.test.ts");
        assert.sameMembers(
          version.outside.map((item) => item.path),
          ["config.json", "asset.bin", "empty.json"],
        );
        const seen = new Set([
          ...version.slices.flatMap((slice) => treeIds(slice.roots)),
          ...version.outside.map((item) => item.id),
        ]);
        assert.sameMembers(
          [...seen].filter((id) => version.nodes[id]?.change !== "context"),
          version.files.flatMap((file) => file.nodeIds),
        );
        assert.deepEqual(fileProgress(version, first.read), { total: 6, done: 0 });

        const rows = yield* service.fileRows({
          targetKey: first.targetKey,
          sha: version.sha,
          path: "b.ts",
        });
        assert.include(
          rows.map((row) => row.code),
          "// unchanged 11",
        );
        assert.notInclude(version.nodes[b]?.rows.map((row) => row.code) ?? [], "// unchanged 11");
        assert.deepInclude(rows, { t: "del", old: 2, code: "  return value;" });
        assert.deepInclude(rows, { t: "add", n: 2, code: "  return value * 2;" });

        const request = { targetKey: first.targetKey, sha: version.sha, read: true };
        yield* Effect.forEach(
          [a, b, config],
          (id) => service.markRead({ ...request, nodeIds: [id] }),
          { concurrency: "unbounded" },
        );
        const sql = yield* SqlClient.SqlClient;
        const legacy = digest(JSON.stringify([repo.baseSha, first.headSha, null]));
        assert.equal(
          version.sha,
          digest("reading-path-v2:" + JSON.stringify([repo.baseSha, first.headSha, null])),
        );
        yield* sql`UPDATE pipeline_reading_paths
          SET version_json = json_set(json_remove(version_json, '$.builder'), '$.version.sha', ${legacy}, '$.version.slices', json('[]'))
          WHERE target_key = ${first.targetKey}`;
        const marked = yield* service.load(target);
        assert.equal(marked.version.sha, version.sha);
        assert.equal(marked.version.slices[0]?.name, "A · a.ts#a");
        assert.deepEqual(fileProgress(marked.version, marked.read), { total: 6, done: 3 });
        assert.notInclude(
          unreadFileQueue(marked.version, marked.read).map((item) => item.path),
          "b.ts",
        );

        yield* repo.writeCaller(2);
        yield* repo.run("add", "a.ts");
        yield* repo.commit(repo.repoPath, "second caller change");
        const behind = yield* service.load(target);
        assert.isTrue(behind.diffBehind);
        assert.equal(behind.headSha, first.headSha);
        assert.notEqual(behind.observedSha, first.headSha);
        const second = yield* service.refresh(target);
        assert.isFalse(second.diffBehind);
        assert.equal(second.observedSha, second.headSha);
        assert.notEqual(second.version.sha, version.sha);
        assert.equal(statusOf(second.version, second.read, a), "updated");
        assert.equal(statusOf(second.version, second.read, b), "read");
        assert.equal(statusOf(second.version, second.read, config), "read");
        assert.equal(
          (yield* Effect.flip(service.markRead({ ...request, nodeIds: [b], read: false })))._tag,
          "ReadingPathConflict",
        );
        assert.equal(
          (yield* Effect.flip(
            service.markRead({
              ...request,
              sha: second.version.sha,
              nodeIds: [bridge!],
            }),
          ))._tag,
          "ReadingPathInvalid",
        );

        const uri = formatReferenceUri("review", second.targetKey);
        const card = yield* registry.resolve(uri, true, {});
        assert.isTrue(card.exists);
        assert.include(card.body, "bridge.ts#bridge");
        for (const q of ["@review:service", "@评审:service"]) {
          assert.equal((yield* registry.search({ q }, {}))[0]?.uri, uri);
        }
        const message = formatReferenceToken("Feature review", uri);
        const context = yield* buildReferencedObjectsContext({
          currentMessageText: message,
          priorMessages: [],
          scope: {},
        });
        assert.include(context, "<referenced_objects>");
        assert.include(context, card.title);
        const edge = formatReferenceUri("feishu", "42");
        yield* links.addManual({ fromUri: edge, toUri: uri });
        const graph = yield* registry.graph(uri, 1, {});
        assert.deepInclude(graph.nodes, {
          uri,
          kind: "review",
          exists: true,
          title: card.title,
          summary: card.summary,
        });
        assert.isTrue(graph.edges.some((link) => link.fromUri === edge && link.toUri === uri));
      }).pipe(Effect.provide(layer)),
  );

  it.live(
    "discovers linked worktrees and includes committed, staged, unstaged, and untracked changes offline",
    () =>
      Effect.gen(function* () {
        const repo = yield* fixture();
        const service = yield* ReadingPath.ReadingPathService;
        const linked = repo.path.join(repo.root, "client-task");
        yield* repo.runIn(repo.secondary, "worktree", "add", "-b", "task", linked);
        const write = (relative: string, text: string) =>
          repo.fs.writeFileString(repo.path.join(linked, relative), text);
        yield* write("widget.py", "def widget():\n    return 2\n");
        yield* repo.runIn(linked, "add", "widget.py");
        yield* repo.commit(linked, "task commit");
        yield* write("staged.txt", "added to index\n");
        yield* repo.runIn(linked, "add", "staged.txt");
        yield* write("staged.txt", "staged and then edited\n");
        yield* write("loose.txt", "untracked\n");
        yield* write(".env", "DO_NOT_READ=fixture\n");
        yield* repo.fs.symlink(repo.path.join(linked, ".env"), repo.path.join(linked, "link"));
        const choices = yield* service.targets({ projectId });
        assert.sameMembers(
          choices.flatMap(({ target }) => (target.kind === "local" ? [target.repoPath] : [])),
          [repo.repoPath, repo.secondary, linked],
        );
        const target: ReadingTarget = { kind: "local", projectId, repoPath: linked };
        const first = yield* service.load(target);
        assert.sameMembers(
          first.version.files.map((file) => file.path),
          ["widget.py", "staged.txt", "loose.txt", ".env", "link"],
        );
        assert.equal(
          first.version.nodes[hunkOf(first.version, "widget.py")]?.label,
          "widget.py#widget",
        );
        assert.include(
          first.version.nodes[hunkOf(first.version, "staged.txt")]?.rows.map((row) => row.code) ??
            [],
          "staged and then edited",
        );
        assert.notInclude(JSON.stringify(first.version), "DO_NOT_READ");
        const loose = hunkOf(first.version, "loose.txt");
        yield* service.markRead({
          targetKey: first.targetKey,
          sha: first.version.sha,
          nodeIds: [loose],
          read: true,
        });
        yield* write("loose.txt", "edited outside Git\n");
        const behind = yield* service.load(target);
        assert.equal(behind.headSha, behind.observedSha);
        assert.isTrue(behind.diffBehind);
        const second = yield* service.refresh(target);
        assert.isFalse(second.diffBehind);
        assert.equal(statusOf(second.version, second.read, loose), "updated");
        assert.equal(
          (yield* Effect.flip(service.load({ ...target, repoPath: repo.root })))._tag,
          "ReadingPathInvalid",
        );
      }).pipe(Effect.provide(layer)),
  );

  it.live("resolves a GitHub PR from matching local pull refs with the forge CLI offline", () =>
    Effect.gen(function* () {
      const repo = yield* fixture();
      const service = yield* ReadingPath.ReadingPathService;
      yield* repo.run("remote", "add", "origin", "https://github.com/example/reading.git");
      yield* repo.run("update-ref", "refs/pull/37/head", "HEAD");
      yield* repo.run("update-ref", "refs/pull/37/base", repo.baseSha);
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("reading-path-pull-request");
      const thread = makeThread(threadId, yield* DateTime.now, {
        projectId,
        linkedPullRequest: {
          projectId,
          repository: "example/reading",
          number: 37,
          url: "https://github.com/example/reading/pull/37",
        },
      });
      yield* sink.write({ events: [threadCreatedEvent("reading-path-pull-linked", thread)] });
      assert.deepInclude(
        (yield* service.targets({ projectId, threadId })).map(({ target }) => target),
        {
          kind: "pr",
          projectId,
          repoSlug: "example/reading",
          pullNumber: 37,
        },
      );
      const snapshot = yield* service.load({
        kind: "pr",
        projectId,
        repoSlug: "Example/Reading",
        pullNumber: 37,
      });
      assert.equal(snapshot.targetKey, "pr:example/reading#37");
      assert.equal(snapshot.version.baseSha, repo.baseSha);
      assert.include(snapshot.version.slices[0]?.tests ?? [], "a.test.ts");
    }).pipe(Effect.provide(layer)),
  );
});
