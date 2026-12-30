/**
 * Keeps a copy of the org's skills, prompts and agent profiles in `<stateDir>/org-skills/<orgSlug>`
 * while this machine is linked. The cloud decides what the machine gets, and what it no longer
 * lists goes. Nothing runs these files: they are there for people and agents to read.
 *
 * @module cloud/CabriCodeSkillSync
 */
import * as CabriCodeApi from "@cabricode/issue-tracker-cabricode/server/CabriCodeApi";
import {
  CABRICODE_ORG_SKILL_SLUG,
  CabriCodeAuthError,
  CabriCodeNotFoundError,
  type CabriCodeOrgSkill,
  CabriCodeOrgSkillKind,
  type CabriCodeOrgSkillList,
} from "@t3tools/contracts/cabricodeCloud";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { readLinkedCloud } from "../issue/IssueTrackerHostLive.ts";

const LINK_CHECK_INTERVAL = "30 seconds";
const SYNC_INTERVAL = Duration.minutes(5);
const RETRY_BASE_MS = 5_000;
const REQUEST_TIMEOUT = "30 seconds";
const MANIFEST = "manifest.json";
const METADATA = "metadata.json";

const FILE_NAMES: Record<CabriCodeOrgSkillKind, string> = {
  skill: "SKILL.md",
  prompt: "PROMPT.md",
  agent_profile: "PROFILE.md",
};

type LinkedCloud = NonNullable<Effect.Success<ReturnType<typeof readLinkedCloud>>>;

class OrgSkillPathError extends Schema.TaggedError<OrgSkillPathError>()("OrgSkillPathError", {
  path: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `${this.detail}: ${this.path}`;
  }
}

const Manifest = Schema.fromJsonString(
  Schema.Struct({
    /** Of the list this was written from. Null when some of it could not be, to try again. */
    digest: Schema.NullOr(Schema.String),
    syncedAt: Schema.String,
    skills: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        slug: Schema.String,
        kind: CabriCodeOrgSkillKind,
        name: Schema.String,
        description: Schema.String,
        version: Schema.Number,
        /** From the manifest's own folder. */
        file: Schema.String,
      }),
    ),
  }),
);
const decodeManifest = Schema.decodeUnknownOption(Manifest);

const toJson = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const contentOf = ({ kind, name, description, content }: CabriCodeOrgSkill) =>
  kind !== "skill" || /^\uFEFF?---\r?\n/u.test(content)
    ? content
    : // A JSON string is a YAML string too, whatever is in it.
      `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${content}`;

/** The copy under `stateDir`, which has to exist. */
const makeFiles = Effect.fnUntraced(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(stateDir, "org-skills");

  /** What is at `target` itself, not behind a link there. */
  const typeOf = (target: string) =>
    fs.lstat(target).pipe(
      Effect.map((info) => info.type),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
  /** The folder for a slug the cloud sent, which is not trusted to be one. */
  const inside = (parent: string, slug: string) => {
    const target = path.resolve(parent, slug);
    return CABRICODE_ORG_SKILL_SLUG.test(slug) && path.dirname(target) === path.resolve(parent)
      ? Effect.succeed(target)
      : Effect.fail(new OrgSkillPathError({ path: slug, detail: "Not a usable slug" }));
  };
  const ownDirectory = Effect.fnUntraced(function* (target: string) {
    const type = yield* typeOf(target);
    if (type === null) return yield* fs.makeDirectory(target, { mode: 0o700 });
    if (type !== "Directory") {
      return yield* new OrgSkillPathError({ path: target, detail: "Not a folder of its own" });
    }
  });
  const writeFile = Effect.fnUntraced(function* (filePath: string, contents: string) {
    const type = yield* typeOf(filePath);
    if (type !== null && type !== "File") {
      return yield* new OrgSkillPathError({ path: filePath, detail: "Not a file of its own" });
    }
    yield* writeFileStringAtomically({ filePath, contents });
  });
  /** Removes a link itself and never what it points to. */
  const prune = Effect.fnUntraced(function* (directory: string, keep: ReadonlySet<string>) {
    for (const name of yield* fs.readDirectory(directory)) {
      if (!keep.has(name)) yield* fs.remove(path.join(directory, name), { recursive: true });
    }
  });

  const writeSkill = Effect.fnUntraced(function* (orgDirectory: string, skill: CabriCodeOrgSkill) {
    const { id, slug, kind, name, description, version, modelPolicy } = skill;
    const directory = yield* inside(orgDirectory, slug);
    yield* ownDirectory(directory);
    const fileName = FILE_NAMES[kind];
    yield* writeFile(path.join(directory, fileName), contentOf(skill));
    yield* writeFile(
      path.join(directory, METADATA),
      toJson({ id, slug, kind, version, modelPolicy }),
    );
    yield* prune(directory, new Set([fileName, METADATA]));
    return { id, slug, kind, name, description, version, file: `${slug}/${fileName}` };
  });

  return {
    /** Makes the copy what `list` says. Skips one it cannot write safely, and tries it again. */
    write: Effect.fn("CabriCodeSkillSync.write")(function* (
      orgSlug: string,
      list: CabriCodeOrgSkillList,
    ) {
      const orgDirectory = yield* inside(root, orgSlug);
      yield* ownDirectory(root);
      yield* ownDirectory(orgDirectory);
      const manifestPath = path.join(orgDirectory, MANIFEST);
      const held =
        (yield* typeOf(manifestPath)) === "File"
          ? decodeManifest(yield* fs.readFileString(manifestPath))
          : Option.none();
      if (Option.getOrUndefined(held)?.digest !== list.digest) {
        const written = yield* Effect.forEach(list.skills, (skill) =>
          writeSkill(orgDirectory, skill).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not write a skill of the organization", {
                slug: skill.slug,
                cause,
              }).pipe(Effect.as(null)),
            ),
          ),
        );
        const skills = written.filter((entry) => entry !== null);
        yield* writeFile(
          manifestPath,
          toJson({
            digest: skills.length === list.skills.length ? list.digest : null,
            syncedAt: DateTime.formatIso(yield* DateTime.now),
            skills,
          }),
        );
      }
      // After the manifest and every time, so that a crash in between leaves nothing behind.
      yield* prune(orgDirectory, new Set([MANIFEST, ...list.skills.map(({ slug }) => slug)]));
      yield* prune(root, new Set([orgSlug]));
    }),
    clear: Effect.fn("CabriCodeSkillSync.clear")(function* () {
      const type = yield* typeOf(root);
      if (type === null) return;
      if (type !== "Directory") {
        return yield* new OrgSkillPathError({ path: root, detail: "Not a folder of its own" });
      }
      yield* fs.remove(root, { recursive: true });
    }),
  };
});

/** The cloud's own word that nothing here is for this machine, unlike a proxy's or no answer. */
const isRefusal = Schema.is(Schema.Union([CabriCodeAuthError, CabriCodeNotFoundError]));

export const make = Effect.fnUntraced(function* <E>(source: {
  readonly stateDir: string;
  /** Null while the machine is not linked. */
  readonly linkedCloud: Effect.Effect<LinkedCloud | null, E>;
}) {
  const files = yield* makeFiles(source.stateDir);
  const httpClient = yield* HttpClient.HttpClient;

  /** Once: what the cloud has for this machine, or nothing without a link. */
  const sync = Effect.fn("CabriCodeSkillSync.sync")(function* (cloud: LinkedCloud | null) {
    if (cloud === null) return yield* files.clear();
    const client = yield* CabriCodeApi.makeCloudClient(cloud).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    const answer = yield* Effect.gen(function* () {
      const { orgs } = yield* client.orgs.list();
      // A machine's credential reaches the one org it was linked to.
      const [org] = orgs;
      if (org === undefined) return null;
      const list = yield* client.orgSkillsClient.list({ params: { orgId: org.id } });
      return { org, list };
    }).pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      // Unlinked from the dashboard, or the org is suspended.
      Effect.catchIf(isRefusal, () => Effect.succeed(null)),
    );
    yield* answer === null ? files.clear() : files.write(answer.org.slug, answer.list);
  });

  const repeat = Effect.fnUntraced(function* (cloud: LinkedCloud | null) {
    let failures = 0;
    while (true) {
      const failed = yield* sync(cloud).pipe(
        Effect.as(false),
        Effect.catch((cause) =>
          // An offline machine retries all day; only the first failure is news.
          (failures === 0 ? Effect.logWarning : Effect.logDebug)(
            "Could not sync the organization's skills",
            { cause },
          ).pipe(Effect.as(true)),
        ),
      );
      const wait = failed
        ? Duration.min(Duration.millis(RETRY_BASE_MS * 2 ** Math.min(failures, 10)), SYNC_INTERVAL)
        : SYNC_INTERVAL;
      failures = failed ? failures + 1 : 0;
      yield* Effect.sleep(wait);
    }
  });

  return {
    sync,
    // shortcut: linking or unlinking is noticed within 30 seconds; signal it if that feels slow.
    keepSyncing: Stream.fromEffectSchedule(
      // A credential that cannot be read says nothing about the link.
      source.linkedCloud.pipe(Effect.option),
      Schedule.spaced(LINK_CHECK_INTERVAL),
    ).pipe(
      Stream.flatMap((read) => Stream.fromIterable(Option.toArray(read))),
      Stream.changesWith((a, b) => a?.url === b?.url && a?.token === b?.token),
      Stream.switchMap((cloud) => Stream.fromEffectDrain(repeat(cloud))),
      Stream.runDrain,
    ),
  };
});

/** Stops with the server. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const { keepSyncing } = yield* make({ stateDir, linkedCloud: readLinkedCloud(secrets) });
    yield* Effect.forkScoped(keepSyncing);
  }),
);
