#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console-in-effect, effecttsgo/crypto-random-uuid, effecttsgo/crypto-random-uuid-in-effect, effecttsgo/global-date-in-effect, effecttsgo/global-fetch-in-effect, effecttsgo/global-json-in-effect -- A command for one dev version on this machine.
/**
 * Fills a dev version with example Products, projects, Work Items, Milestones, Goals, threads in
 * each state and artifacts, and throws away the ones it made before.
 * `node scripts/moorage-next/example-data.ts <data folder of the dev version>`
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import {
  type ChatAttachment,
  ChatAttachmentId,
  CommandId,
  EnvironmentId,
  MessageId,
  type MoorageNoteNode,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { MOORAGE_CONVERSATIONS } from "../../apps/server/scripts/dev-replay/moorageConversations.ts";
import { run } from "../scenarios/shell.ts";
import { environmentId as environmentIdOf, rpcClient, runPromise } from "../scenarios/t3.ts";
import { repositoryKey } from "../../packages/client-runtime/src/moorageRepositories.ts";

import { EXAMPLE_ARTIFACTS } from "./example-artifacts.ts";
import { exampleWork, SAMPLE_PROJECTS } from "./example-work.ts";

const REPO = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");
const EXAMPLE_FILES = NodePath.join(REPO, "scripts/moorage-next/example-files");
const HOUR = 60 * 60 * 1000;

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".csv": "text/csv",
  ".html": "text/html",
  ".json": "application/json",
  ".md": "text/markdown",
  ".mp3": "audio/mpeg",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

type Conversation = (typeof MOORAGE_CONVERSATIONS)[number]["id"];

interface ExampleThread {
  readonly project: keyof typeof PROJECTS;
  readonly title: string;
  readonly conversation: Conversation;
  /** A message can bring an example file along. */
  readonly messages: ReadonlyArray<string | { readonly text: string; readonly file: string }>;
  /** Stays in the queue behind the turn that is at work. */
  readonly queued?: string;
  readonly asksPermission?: boolean;
  readonly after?: "pin" | "snooze" | "settle";
}

// The made-up Work of a dev version joins these by repository.
const PRODUCTS = [
  {
    name: "Moorage Next",
    areas: ["projects", "work", "runs", "checks", "apps"],
    projects: ["moorage-next"],
  },
  {
    name: "Wayfarer",
    areas: ["planning", "sharing", "photos", "operations"],
    projects: ["wayfarer-app", "wayfarer-api"],
  },
  { name: "Lantern", areas: ["reader"], projects: ["lantern"] },
] as const;

const PROJECTS = {
  "wayfarer-app": {
    title: "Wayfarer App",
    repository: "https://github.com/example/wayfarer-app.git",
    setup: "pnpm install",
    checks: "pnpm check",
    files: {
      "README.md": "# Wayfarer App\n\nPlan a trip with friends.\n",
      "package.json": '{\n  "name": "wayfarer-app",\n  "private": true\n}\n',
      "docs/sharing.md": "# Sharing\n\nA trip can be shared with a link. It never ends.\n",
      "src/share/link.ts":
        "export function makeLink(trip: string) {\n  return { trip, code: randomCode() };\n}\n",
    },
    pictures: ["ended-link.png", "share-button.png", "trip-on-tablet.webp"],
    /** Not committed, so the thread has changes to look at. */
    changed: {
      "docs/sharing.md":
        "# Sharing\n\nA trip can be shared with a link. The link stops after a week.\n\nThe owner can switch it off before that.\n",
      "src/share/EndedPage.tsx":
        "export const EndedPage = () => (\n  <main>\n    <h1>This link has ended</h1>\n  </main>\n);\n",
    },
  },
  "wayfarer-api": {
    title: "Wayfarer API",
    repository: "https://github.com/example/wayfarer-api.git",
    setup: "pnpm install",
    checks: "pnpm check",
    files: {
      "README.md": "# Wayfarer API\n\nKeeps the trips and their photos.\n",
      "src/count.ts": 'export const shared = from("shared_trips");\n',
      "data/shared-trips.csv": "week,shared,opened\n43,31,140\n44,29,122\n45,40,188\n",
    },
    pictures: [],
    changed: {},
  },
  "moorage-next": {
    title: "Moorage Next",
    repository: "https://github.com/herki18/moorage-next.git",
    setup: "vp i",
    checks: "vp run check:changed",
    files: { "README.md": "# Moorage Next\n\nAn example folder, not the real code.\n" },
    pictures: ["share-button.png"],
    changed: {},
  },
  lantern: {
    title: "Lantern",
    repository: "https://github.com/example/lantern.git",
    setup: "pnpm install",
    checks: "pnpm test",
    files: { "README.md": "# Lantern\n\nA quiet app for reading books.\n" },
    pictures: [],
    changed: {},
  },
} as const;

// In the order they are made: the last one stands at the top of the list.
const THREADS: ReadonlyArray<ExampleThread> = [
  {
    project: "wayfarer-app",
    title: "Write the guide",
    conversation: "wayfarer-short",
    messages: ["Write a short guide for new people."],
    after: "settle",
  },
  {
    project: "moorage-next",
    title: "One page for an item",
    conversation: "wayfarer-short",
    messages: ["Let an item open beside its list.", "Does that work on a tablet too?"],
    after: "settle",
  },
  {
    project: "wayfarer-app",
    title: "Try a bigger map",
    conversation: "wayfarer-short",
    messages: ["Try the trip page with a map that fills it."],
    after: "snooze",
  },
  {
    project: "wayfarer-app",
    title: "A sound for new photos",
    conversation: "wayfarer-failed",
    messages: ["Make a short sound for a new photo."],
  },
  {
    project: "lantern",
    title:
      "A book opens on the page it was left on, also when it was last read on another device without a connection",
    conversation: "wayfarer-review",
    messages: ["Look at how the last page is kept, and tell me what is missing."],
  },
  {
    project: "wayfarer-api",
    title: "Count shared trips",
    conversation: "wayfarer-failed-command",
    messages: [
      {
        text: "How many trips were shared in the last weeks? This is what I have.",
        file: "shared-trips-per-week.csv",
      },
    ],
  },
  {
    project: "wayfarer-api",
    title: "The way of a photo",
    conversation: "wayfarer-page",
    messages: ["Draw me where a photo goes, and where it is stored twice."],
  },
  {
    project: "wayfarer-app",
    title: "The trip page on a tablet",
    conversation: "wayfarer-pictures",
    messages: [
      "Make the trip page good on a tablet.",
      { text: "The map jumps back when I add a photo.", file: "map-jumps-back.webp" },
    ],
  },
  {
    project: "wayfarer-app",
    title: "A second look at the share page",
    conversation: "wayfarer-helper",
    messages: ["Look at the share page and its links. Take a helper for the links."],
  },
  {
    project: "wayfarer-app",
    title: "Review of the share links",
    conversation: "wayfarer-review",
    messages: ["Review the change to the share links."],
  },
  {
    project: "moorage-next",
    title: "Projects from a link",
    conversation: "wayfarer-question",
    messages: ["Let people add a Project by pasting a link."],
  },
  {
    project: "wayfarer-api",
    title: "Photos stored twice",
    conversation: "wayfarer-permission",
    messages: ["Some photos are stored twice. Find them and clean up."],
    asksPermission: true,
  },
  {
    project: "wayfarer-app",
    title: "Sharing without accounts",
    conversation: "wayfarer-question",
    messages: ["Friends should see a trip without making an account."],
  },
  {
    project: "wayfarer-app",
    title: "Share links that end",
    conversation: "wayfarer-share-links",
    messages: [
      "A shared link should stop working by itself after a week.",
      "What does a friend see then?",
      "Good. I also want to switch a link off myself.",
    ],
    queued: "Also tell me when a link is about to end.",
    after: "pin",
  },
];

const inside = (folder: string, path: string) => path === folder || path.startsWith(`${folder}/`);

/** The data folder to fill. Never one that holds somebody's real work. */
function devHome(given: string | undefined) {
  if (given === undefined) throw new Error("Name the data folder of the dev version.");
  const home = NodeFS.realpathSync(given);
  const real = [".t3/userdata", ".local/share/moorage-next"].map((folder) =>
    NodePath.join(NodeOS.homedir(), folder),
  );
  if (
    home === NodePath.join(NodeOS.homedir(), ".t3") ||
    real.some((folder) => inside(folder, home))
  )
    throw new Error(`${home} holds real work, so it gets no examples.`);
  return home;
}

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  run("git", ["-c", "user.name=Example", "-c", "user.email=example@example.invalid", ...args], {
    cwd,
  });

function write(folder: string, files: Readonly<Record<string, string>>) {
  for (const [name, content] of Object.entries(files)) {
    const path = NodePath.join(folder, name);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  }
}

/** Forgets artifacts of this dev version. The server has no call for it: its bin empties as a whole. */
function forgetArtifacts(home: string, { numbers, threadIds }: Made) {
  const path = NodePath.join(home, "userdata/moorage.sqlite");
  if (!NodeFS.existsSync(path)) return;
  const database = new NodeSqlite.DatabaseSync(path, { timeout: 10_000 });
  const old = `SELECT number FROM artifacts
    WHERE number IN (SELECT value FROM json_each(?1))
      OR (made_by = 'agent' AND thread_id IN (SELECT value FROM json_each(?2)))`;
  const which = [JSON.stringify(numbers), JSON.stringify(threadIds)] as const;
  database.exec("BEGIN IMMEDIATE");
  database
    .prepare(
      `INSERT OR IGNORE INTO artifact_unused_bytes (sha256)
       SELECT sha256 FROM artifacts WHERE sha256 IS NOT NULL AND number IN (${old})
       UNION SELECT sha256 FROM artifact_note_pictures WHERE number IN (${old})`,
    )
    .run(...which);
  database.prepare(`DELETE FROM artifacts WHERE number IN (${old})`).run(...which);
  database.exec("COMMIT");
  database.close();
}

/** What a run made, so the next one takes away that and nothing a person made. */
interface Made {
  readonly numbers: ReadonlyArray<number>;
  readonly threadIds: ReadonlyArray<string>;
  /** Slugs of the Products, which take their Projects along. */
  readonly products?: ReadonlyArray<string>;
  /** Numbers of the Work Items, Milestones and Goals. */
  readonly work?: ReadonlyArray<number>;
}

const fill = Effect.fn("moorage.exampleData")(function* (home: string) {
  const { origin } = JSON.parse(
    NodeFS.readFileSync(NodePath.join(home, "userdata/server-runtime.json"), "utf8"),
  ) as { origin: string };
  const client = yield* rpcClient(home, origin);
  const settings = yield* client["server.getSettings"]({});
  const instanceId = ProviderInstanceId.make("devReplay");
  if (settings.providerInstances[instanceId] === undefined)
    throw new Error("This is not a dev version: it has no Replay agent.");
  const dispatch = client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand];
  const mutate = client["projects.mutate"];
  const commandId = () => CommandId.make(crypto.randomUUID());

  const examples = NodePath.join(home, "examples");
  const database = new NodeSqlite.DatabaseSync(NodePath.join(home, "userdata/statev2.sqlite"), {
    readOnly: true,
  });
  const old = database
    .prepare("SELECT project_id, workspace_root FROM projection_projects WHERE deleted_at IS NULL")
    .all() as Array<{ project_id: string; workspace_root: string }>;
  const madeFile = NodePath.join(examples, "made.json");
  const threadsOf = database.prepare(
    "SELECT thread_id FROM orchestration_v2_projection_threads WHERE project_id = ?",
  );
  const before: Made = NodeFS.existsSync(madeFile)
    ? (JSON.parse(NodeFS.readFileSync(madeFile, "utf8")) as Made)
    : // Examples of a version that kept no account of them.
      {
        numbers: [],
        threadIds: old
          .filter(({ workspace_root }) => inside(examples, workspace_root))
          .flatMap(({ project_id }) => threadsOf.all(project_id))
          .map(({ thread_id }) => String(thread_id)),
      };
  for (const { project_id, workspace_root } of old) {
    if (!inside(examples, workspace_root)) continue;
    yield* mutate({
      type: "project.delete",
      commandId: commandId(),
      projectId: ProjectId.make(project_id),
      force: true,
    });
  }
  forgetArtifacts(home, before);
  if ((before.work ?? []).length > 0)
    yield* client["moorage.work.remove"]({ numbers: before.work ?? [] });
  const { products: kept } = yield* client["moorage.products.list"]({});
  for (const slug of before.products ?? []) {
    const product = kept.find((entry) => entry.slug === slug);
    if (product)
      yield* client["moorage.products.removeProduct"]({
        slug,
        expectedRevision: product.revision,
      });
  }
  // The server may still be writing in a project that was just deleted.
  NodeFS.rmSync(examples, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  const numbers: Array<number> = [];
  const threadIds: Array<string> = [];
  const products: Array<string> = [];
  const work: Array<number> = [];
  const account = () =>
    NodeFS.writeFileSync(
      madeFile,
      JSON.stringify({ numbers, threadIds, products, work } satisfies Made),
    );

  /** Sends an example file the way the app sends one. */
  const upload = Effect.fn("moorage.exampleUpload")(function* (name: string) {
    const bytes = NodeFS.readFileSync(NodePath.join(EXAMPLE_FILES, name));
    const mimeType = MIME_TYPES[NodePath.extname(name)]!;
    const sizeBytes = bytes.byteLength;
    const { attachmentId, relativeUrl } = yield* client["attachments.createUploadUrl"]({
      type: "file",
      name,
      mimeType,
      sizeBytes,
    });
    const sent = yield* Effect.promise(() =>
      fetch(new URL(relativeUrl, origin), {
        method: "POST",
        headers: { "content-type": mimeType },
        body: bytes,
      }),
    );
    if (!sent.ok) throw new Error(`${name} was not taken: ${sent.status}`);
    return { attachmentId, name, mimeType, sizeBytes };
  });

  /** A name or repository a person already has stays theirs; the example goes without it. */
  const skipped = (what: string) => (refused: { readonly message: string }) =>
    Effect.sync(() => {
      console.log(`- ${what}: ${refused.message}`);
      return null;
    });
  NodeFS.mkdirSync(examples, { recursive: true });
  for (const example of PRODUCTS) {
    const product = yield* client["moorage.products.addProduct"]({
      name: example.name,
      areas: example.areas,
    }).pipe(Effect.catchTags({ MoorageProductRejectedError: skipped(example.name) }));
    if (product === null) continue;
    products.push(product.slug);
    account();
    for (const name of example.projects) {
      const project = PROJECTS[name];
      yield* client["moorage.products.addProject"]({
        product: product.slug,
        repository: project.repository,
        name: project.title,
        setup: project.setup,
        checks: project.checks,
      }).pipe(Effect.catchTags({ MoorageProductRejectedError: skipped(project.title) }));
    }
  }
  console.log(`✓ ${products.length} Products`);

  // The made-up Work goes to the Projects the examples just made, through the server's own call.
  const { products: listed } = yield* client["moorage.products.list"]({});
  const places = new Map(
    SAMPLE_PROJECTS.flatMap((sample) => {
      const key = repositoryKey(sample.repository);
      for (const product of listed) {
        if (!products.includes(product.slug)) continue;
        const project = product.projects.find((entry) => repositoryKey(entry.repository) === key);
        if (project)
          return [
            [
              sample.slug,
              { product: product.slug, project: project.slug, repository: sample.repository },
            ] as const,
          ];
      }
      return [];
    }),
  );
  const held = yield* client["moorage.work.list"]({});
  const taken = new Set([
    ...held.items.map(({ number }) => number),
    ...held.milestones.map(({ number }) => number),
    ...held.goals.map(({ number }) => number),
  ]);
  const { work: made, threads: workedOn } = exampleWork(places, taken, Date.now());
  yield* client["moorage.work.put"](made);
  work.push(
    ...(made.items ?? []).map(({ number }) => number),
    ...(made.milestones ?? []).map(({ number }) => number),
    ...(made.goals ?? []).map(({ number }) => number),
  );
  account();
  console.log(
    `✓ ${made.items?.length ?? 0} Work Items, ${made.milestones?.length ?? 0} Milestones and ${made.goals?.length ?? 0} Goals`,
  );
  const environmentId = EnvironmentId.make(yield* environmentIdOf(origin));

  const projectIds = new Map<string, ProjectId>();
  for (const [name, project] of Object.entries(PROJECTS)) {
    const folder = NodePath.join(examples, name);
    write(folder, project.files);
    for (const picture of project.pictures) {
      NodeFS.mkdirSync(NodePath.join(folder, "docs/pictures"), { recursive: true });
      NodeFS.copyFileSync(
        NodePath.join(EXAMPLE_FILES, picture),
        NodePath.join(folder, "docs/pictures", picture),
      );
    }
    if (name === "wayfarer-app")
      NodeFS.copyFileSync(
        NodePath.join(EXAMPLE_FILES, "map-jumps-back.webp"),
        NodePath.join(folder, "docs/pictures/map.webp"),
      );
    if (name === "wayfarer-api") {
      NodeFS.mkdirSync(NodePath.join(folder, "docs"), { recursive: true });
      NodeFS.copyFileSync(
        NodePath.join(EXAMPLE_FILES, "photo-path.html"),
        NodePath.join(folder, "docs/photo-path.html"),
      );
    }
    yield* git(folder, "init", "--quiet", "--initial-branch=main");
    yield* git(folder, "remote", "add", "origin", project.repository);
    // One of these is the real repository: an example must never reach it.
    yield* git(
      folder,
      "remote",
      "set-url",
      "--push",
      "origin",
      "file:///examples-are-never-pushed",
    );
    yield* git(folder, "add", "--all");
    yield* git(folder, "commit", "--quiet", "--message", "Start");
    write(folder, project.changed);
    const created = yield* mutate({
      type: "project.create",
      commandId: commandId(),
      projectId: ProjectId.make(crypto.randomUUID()),
      title: project.title,
      workspaceRoot: folder,
    });
    projectIds.set(name, created.id);
  }

  for (const example of EXAMPLE_ARTIFACTS) {
    const projectId = projectIds.get(example.project)!;
    const { title } = example;
    let number: number;
    if (example.type === "file") {
      const { sizeBytes: _, ...sent } = yield* upload(example.file);
      ({ number } = yield* client["moorage.artifacts.addFile"]({
        upload: sent,
        title,
        projectId,
        ...(example.snap ? { snap: example.snap } : {}),
      }));
    } else {
      const empty = yield* client["moorage.artifacts.addNote"]({
        title,
        note: { type: "doc" },
        projectId,
      });
      ({ number } = empty);
      const content: Array<MoorageNoteNode> = [];
      for (const node of example.note.content ?? []) {
        if (node.type !== "picture") {
          content.push(node);
          continue;
        }
        const { sizeBytes: _, ...sent } = yield* upload(String(node.attrs?.file));
        const { key } = yield* client["moorage.artifacts.addNotePicture"]({ number, upload: sent });
        content.push({ ...node, attrs: { ...node.attrs, key } });
      }
      yield* client["moorage.artifacts.update"]({
        number,
        expectedRevision: empty.revision,
        note: { ...example.note, content },
      });
    }
    numbers.push(number);
    account();
    if (example.inBin) yield* client["moorage.artifacts.remove"]({ numbers: [number] });
  }
  console.log(`✓ ${EXAMPLE_ARTIFACTS.length} artifacts`);

  const statusOf = database.prepare(
    "SELECT status FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 1",
  );
  const waitsForPerson = database.prepare(
    "SELECT 1 FROM orchestration_v2_projection_runtime_requests WHERE thread_id = ? AND status = 'pending' LIMIT 1",
  );
  /** A turn is over, or waits for the person, or is the one that stays at work. */
  const settled = Effect.fn("moorage.turnSettled")(function* (threadId: ThreadId, stays: boolean) {
    for (let tries = 0; tries < 240; tries += 1) {
      yield* Effect.sleep("250 millis");
      const { status } = (statusOf.get(threadId) ?? {}) as { status?: string };
      if (waitsForPerson.get(threadId) || (stays && status === "running" && tries > 24)) return;
      if (status !== undefined && !["queued", "starting", "running"].includes(status)) return;
    }
    throw new Error(`The thread ${threadId} never came to rest.`);
  });

  for (const example of THREADS) {
    const threadId = ThreadId.make(crypto.randomUUID());
    threadIds.push(threadId);
    account();
    const modelSelection = { instanceId, model: example.conversation };
    yield* dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: commandId(),
      threadId,
      projectId: projectIds.get(example.project)!,
      title: example.title,
      titleRenamed: true,
      modelSelection,
      runtimeMode: example.asksPermission ? "approval-required" : "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    // The items made up for this thread are tied to it the way the app ties them.
    for (const { number } of workedOn.filter(({ title }) => title === example.title))
      yield* client["moorage.work.tie"]({ number, environmentId, threadId, how: "worked_on" });
    const send = (
      text: string,
      type: "start_immediately" | "queue_after_active",
      attachments: ReadonlyArray<ChatAttachment> = [],
    ) =>
      dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: commandId(),
        threadId,
        messageId: MessageId.make(crypto.randomUUID()),
        text,
        attachments,
        modelSelection,
        dispatchMode: { type },
      });
    for (const [index, message] of example.messages.entries()) {
      if (typeof message === "string") yield* send(message, "start_immediately");
      else {
        const { attachmentId, ...file } = yield* upload(message.file);
        const type = file.mimeType.startsWith("image/") ? "image" : "file";
        const id = ChatAttachmentId.make(attachmentId);
        yield* send(message.text, "start_immediately", [{ type, id, ...file }]);
      }
      const last = index === example.messages.length - 1;
      yield* settled(threadId, last && example.queued !== undefined);
    }
    // What the script attached. A file a person adds to the thread later stays theirs.
    const kept = yield* client["moorage.artifacts.list"]({ threadId });
    numbers.push(...kept.artifacts.map(({ number }) => number));
    account();
    if (example.queued) yield* send(example.queued, "queue_after_active");
    if (example.after === "pin")
      yield* dispatch({ type: "thread.pin", commandId: commandId(), threadId });
    if (example.after === "settle")
      yield* dispatch({ type: "thread.settle", commandId: commandId(), threadId });
    if (example.after === "snooze")
      yield* dispatch({
        type: "thread.snooze",
        commandId: commandId(),
        threadId,
        snoozedUntil: new Date(Date.now() + 20 * HOUR).toISOString(),
      });
    console.log(`✓ ${example.title}`);
  }
  database.close();
});

await runPromise(fill(devHome(process.argv[2])).pipe(Effect.scoped));
process.exit(0);
