// oxlint-disable effecttsgo/node-builtin-import -- looks at the disk without the code under test.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { CabriCodeOrgSkill } from "@t3tools/contracts/cabricodeCloud";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import * as CabriCodeSkillSync from "./CabriCodeSkillSync.ts";

const LINK = { url: "https://cloud.example.test", token: "credential" };
const ORG = { id: "org_acme", slug: "acme", name: "Acme", role: "member" };

const skill = (slug: string, change: Partial<CabriCodeOrgSkill> = {}): CabriCodeOrgSkill => ({
  id: `id-${slug}`,
  teamId: null,
  slug,
  name: `The "${slug}": one`,
  description: "",
  kind: "skill",
  content: `# ${slug}\n`,
  modelPolicy: null,
  version: 1,
  updatedAt: "2026-12-29T10:00:00.000Z",
  ...change,
});

/** A cloud that answers what `cloud` holds, and what was asked of it. */
const fakeCloud = () => {
  const cloud = {
    orgs: [ORG],
    digest: "one",
    skills: [] as Array<CabriCodeOrgSkill>,
    failure: undefined as { status: number; body: object; path?: string } | undefined,
    asked: [] as Array<string>,
  };
  const httpClient = HttpClient.make((request) =>
    Effect.sync(() => {
      expect(request.headers.authorization).toBe("Bearer credential");
      const path = request.url.replace(LINK.url, "");
      cloud.asked.push(path);
      const { orgs, digest, skills, failure } = cloud;
      return HttpClientResponse.fromWeb(
        request,
        failure && path === (failure.path ?? path)
          ? Response.json(failure.body, { status: failure.status })
          : Response.json(path === "/v1/orgs" ? { orgs } : { digest, skills }),
      );
    }),
  );
  return { cloud, httpClient };
};

/** A machine with a disk of its own. */
const start = Effect.gen(function* () {
  const stateDir = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cabricode-skills-"))),
    (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true })),
  );
  const { cloud, httpClient } = fakeCloud();
  const { sync } = yield* CabriCodeSkillSync.make({
    stateDir,
    linkedCloud: Effect.succeed(LINK),
  }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
  const root = NodePath.join(stateDir, "org-skills");
  const at = (...path: ReadonlyArray<string>) => NodePath.join(root, "acme", ...path);
  return {
    cloud,
    stateDir,
    root,
    at,
    sync,
    read: (...path: ReadonlyArray<string>) => NodeFS.readFileSync(at(...path), "utf8"),
    manifest: () => JSON.parse(NodeFS.readFileSync(at("manifest.json"), "utf8")),
    /** Every file and link under the copy. */
    tree: () =>
      NodeFS.readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => !entry.isDirectory())
        .map((entry) => NodePath.relative(root, NodePath.join(entry.parentPath, entry.name)))
        .toSorted(),
    /** A folder next to the copy, which no sync may touch. */
    outside: () => {
      const directory = NodePath.join(stateDir, "mine");
      NodeFS.mkdirSync(directory);
      NodeFS.writeFileSync(NodePath.join(directory, "SKILL.md"), "mine");
      return {
        directory,
        untouched: () => {
          expect(NodeFS.readdirSync(directory)).toEqual(["SKILL.md"]);
          expect(NodeFS.readFileSync(NodePath.join(directory, "SKILL.md"), "utf8")).toBe("mine");
        },
      };
    },
  };
});

it.layer(NodeServices.layer)("the copy on a machine", (it) => {
  it.effect("has a folder per entry, and a manifest of them all", () =>
    Effect.gen(function* () {
      const { cloud, sync, read, tree, manifest } = yield* start;
      const modelPolicy = { preferredModel: "claude-opus-5-6" };
      cloud.skills = [
        skill("review", { modelPolicy, description: 'Says: "no"', version: 3 }),
        skill("ready", { content: "---\nname: own\n---\nBody" }),
        skill("notes", { kind: "prompt" }),
        skill("backend", { kind: "agent_profile" }),
      ];
      yield* sync(LINK);
      expect(tree()).toEqual([
        "acme/backend/PROFILE.md",
        "acme/backend/metadata.json",
        "acme/manifest.json",
        "acme/notes/PROMPT.md",
        "acme/notes/metadata.json",
        "acme/ready/SKILL.md",
        "acme/ready/metadata.json",
        "acme/review/SKILL.md",
        "acme/review/metadata.json",
      ]);
      expect(read("review", "SKILL.md")).toBe(
        '---\nname: "The \\"review\\": one"\ndescription: "Says: \\"no\\""\n---\n\n# review\n',
      );
      expect(read("ready", "SKILL.md")).toBe("---\nname: own\n---\nBody");
      expect(read("notes", "PROMPT.md")).toBe("# notes\n");
      expect(JSON.parse(read("review", "metadata.json"))).toEqual({
        id: "id-review",
        slug: "review",
        kind: "skill",
        version: 3,
        modelPolicy,
      });
      expect(manifest()).toMatchObject({
        digest: "one",
        syncedAt: expect.any(String),
        skills: [{ slug: "review", version: 3, file: "review/SKILL.md" }, {}, {}, {}],
      });
    }),
  );

  it.effect("is written again only when the digest is another one", () =>
    Effect.gen(function* () {
      const { cloud, sync, at, read, tree } = yield* start;
      cloud.skills = [skill("a"), skill("b"), skill("c")];
      yield* sync(LINK);
      NodeFS.writeFileSync(at("a", "SKILL.md"), "edited here");
      NodeFS.mkdirSync(at("left-by-a-crash"));
      yield* sync(LINK);
      expect(read("a", "SKILL.md")).toBe("edited here");
      expect(NodeFS.existsSync(at("left-by-a-crash"))).toBe(false);

      // One changed its kind, one is no longer listed.
      cloud.digest = "two";
      cloud.skills = [skill("a"), skill("b", { kind: "prompt", version: 2 })];
      yield* sync(LINK);
      expect(read("a", "SKILL.md")).toContain("# a");
      expect(tree()).toEqual([
        "acme/a/SKILL.md",
        "acme/a/metadata.json",
        "acme/b/PROMPT.md",
        "acme/b/metadata.json",
        "acme/manifest.json",
      ]);
    }),
  );

  it.effect("goes with the link, but not when the cloud is only unwell", () =>
    Effect.gen(function* () {
      const { cloud, sync, root, tree } = yield* start;
      cloud.skills = [skill("a")];
      yield* sync(LINK);
      const kept = tree();
      for (const failure of [
        { status: 503, body: {} },
        // An older cloud, or a proxy: neither knows whether this machine may have them.
        { status: 404, body: { message: "Not found" } },
      ]) {
        cloud.failure = failure;
        yield* Effect.flip(sync(LINK));
        expect(tree()).toEqual(kept);
      }
      const refusal = (tag: string, status: number) => ({
        status,
        body: { _tag: tag, detail: "No." },
      });
      const gone: ReadonlyArray<ReturnType<typeof sync>> = [
        sync(null),
        Effect.suspend(() => {
          cloud.failure = refusal("CabriCodeAuthError", 401);
          return sync(LINK);
        }),
        Effect.suspend(() => {
          const path = "/v1/orgs/org_acme/skills";
          cloud.failure = { ...refusal("CabriCodeNotFoundError", 404), path };
          return sync(LINK);
        }),
        Effect.suspend(() => {
          cloud.orgs = [];
          return sync(LINK);
        }),
      ];
      for (const ending of gone) {
        cloud.failure = undefined;
        yield* sync(LINK);
        expect(tree()).toEqual(kept);
        yield* ending;
        expect(NodeFS.existsSync(root)).toBe(false);
      }
    }),
  );

  it.effect("leaves when the machine moves to another organization", () =>
    Effect.gen(function* () {
      const { cloud, sync, tree } = yield* start;
      cloud.skills = [skill("a")];
      yield* sync(LINK);
      cloud.orgs = [{ ...ORG, id: "org_globex", slug: "globex" }];
      yield* sync(LINK);
      expect(tree()).toEqual([
        "globex/a/SKILL.md",
        "globex/a/metadata.json",
        "globex/manifest.json",
      ]);
    }),
  );

  it.effect.each(["..", ".", "../mine", "a/b", "/etc", "A", "", "a".repeat(64), "a\nb"])(
    "takes no path from the cloud: %j",
    (bad) =>
      Effect.gen(function* () {
        const { cloud, sync, root, tree, manifest, outside } = yield* start;
        const { untouched } = outside();
        cloud.skills = [skill(bad), skill("good")];
        yield* sync(LINK);
        // The others are there, and it is tried again.
        expect(tree()).toEqual([
          "acme/good/SKILL.md",
          "acme/good/metadata.json",
          "acme/manifest.json",
        ]);
        expect(manifest().digest).toBeNull();
        untouched();

        cloud.orgs = [{ ...ORG, slug: bad }];
        yield* Effect.flip(sync(LINK));
        expect(NodeFS.readdirSync(root)).toEqual(["acme"]);
        untouched();
      }),
  );

  it.effect("never writes or deletes through a link", () =>
    Effect.gen(function* () {
      const { cloud, sync, root, at, tree, manifest, outside } = yield* start;
      const { directory, untouched } = outside();
      cloud.skills = [skill("a"), skill("b"), skill("c")];
      yield* sync(LINK);

      NodeFS.rmSync(at("a"), { recursive: true });
      NodeFS.symlinkSync(directory, at("a"));
      NodeFS.rmSync(at("b", "SKILL.md"));
      NodeFS.symlinkSync(NodePath.join(directory, "SKILL.md"), at("b", "SKILL.md"));
      NodeFS.symlinkSync(directory, at("c", "extra"));
      cloud.digest = "two";
      yield* sync(LINK);
      untouched();
      expect(manifest()).toMatchObject({ digest: null, skills: [{ slug: "c" }] });

      // Pruning takes the link itself.
      cloud.skills = [];
      yield* sync(LINK);
      untouched();
      expect(tree()).toEqual(["acme/manifest.json"]);

      NodeFS.rmSync(at("manifest.json"));
      NodeFS.symlinkSync(NodePath.join(directory, "SKILL.md"), at("manifest.json"));
      yield* Effect.flip(sync(LINK));
      untouched();
      for (const link of [at(), root]) {
        NodeFS.rmSync(link, { recursive: true });
        NodeFS.symlinkSync(directory, link);
        yield* Effect.flip(sync(LINK));
        untouched();
      }
      yield* Effect.flip(sync(null));
      untouched();
    }),
  );
});

describe("when it syncs", () => {
  /** Without a copy, and without a real disk to wait for. */
  const emptyDisk = Layer.merge(
    Path.layer,
    FileSystem.layerNoop({
      lstat: (path) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method: "lstat",
            pathOrDescriptor: path,
          }),
        ),
    }),
  );

  it.effect("is at once, every five minutes, and ever later while that fails", () =>
    Effect.gen(function* () {
      const { cloud, httpClient } = fakeCloud();
      cloud.orgs = [];
      let link: typeof LINK | null = null;
      const { keepSyncing } = yield* CabriCodeSkillSync.make({
        stateDir: "/state",
        linkedCloud: Effect.suspend(() => Effect.succeed(link)),
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
      yield* Effect.forkScoped(keepSyncing);
      const askedAfter = (
        time: "1 second" | "5 seconds" | "9 seconds" | "30 seconds" | "5 minutes",
      ) =>
        TestClock.adjust(time).pipe(
          Effect.map(() => cloud.asked.splice(0, cloud.asked.length).length),
        );

      expect(yield* askedAfter("5 minutes")).toBe(0);
      link = LINK;
      expect(yield* askedAfter("30 seconds")).toBe(1);
      expect(yield* askedAfter("30 seconds")).toBe(0);
      cloud.failure = { status: 503, body: {} };
      expect(yield* askedAfter("5 minutes")).toBeGreaterThan(0);

      link = null;
      yield* TestClock.adjust("30 seconds");
      cloud.asked.length = 0;
      expect(yield* askedAfter("5 minutes")).toBe(0);
      link = LINK;
      expect(yield* askedAfter("30 seconds")).toBe(1);
      expect(yield* askedAfter("5 seconds")).toBe(1);
      expect(yield* askedAfter("9 seconds")).toBe(0);
      expect(yield* askedAfter("1 second")).toBe(1);
      cloud.failure = undefined;
      expect(yield* askedAfter("5 minutes")).toBe(1);
    }).pipe(Effect.provide(emptyDisk)),
  );
});
