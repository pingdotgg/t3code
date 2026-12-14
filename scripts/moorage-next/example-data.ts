#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console-in-effect, effecttsgo/crypto-random-uuid, effecttsgo/crypto-random-uuid-in-effect, effecttsgo/global-date-in-effect, effecttsgo/global-json-in-effect -- A command for one dev version on this machine.
/**
 * Fills a dev version with example projects and threads, one in each state, and throws away the
 * ones it made before. `node scripts/moorage-next/example-data.ts <data folder of the dev version>`
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import {
  CommandId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { MOORAGE_CONVERSATIONS } from "../../apps/server/scripts/dev-replay/moorageConversations.ts";
import { run } from "../scenarios/shell.ts";
import { rpcClient, runPromise } from "../scenarios/t3.ts";

const REPO = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");
const EXAMPLE_FILES = NodePath.join(REPO, "apps/web/src/moorage/artifacts/files");
const HOUR = 60 * 60 * 1000;

type Conversation = (typeof MOORAGE_CONVERSATIONS)[number]["id"];

interface ExampleThread {
  readonly project: keyof typeof PROJECTS;
  readonly title: string;
  readonly conversation: Conversation;
  readonly messages: ReadonlyArray<string>;
  /** Stays in the queue behind the turn that is at work. */
  readonly queued?: string;
  readonly asksPermission?: boolean;
  readonly after?: "pin" | "snooze" | "settle";
}

const PROJECTS = {
  "wayfarer-app": {
    title: "Wayfarer App",
    repository: "https://github.com/example/wayfarer-app.git",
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
    files: { "README.md": "# Moorage Next\n\nAn example folder, not the real code.\n" },
    pictures: ["share-button.png"],
    changed: {},
  },
  lantern: {
    title: "Lantern",
    repository: "https://github.com/example/lantern.git",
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
    messages: ["How many trips were shared in the last weeks?"],
  },
  {
    project: "wayfarer-app",
    title: "The trip page on a tablet",
    conversation: "wayfarer-pictures",
    messages: ["Make the trip page good on a tablet.", "The map jumps back when I add a photo."],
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
  for (const { project_id, workspace_root } of old) {
    if (!inside(examples, workspace_root)) continue;
    yield* mutate({
      type: "project.delete",
      commandId: commandId(),
      projectId: ProjectId.make(project_id),
      force: true,
    });
  }
  NodeFS.rmSync(examples, { recursive: true, force: true });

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
    const send = (text: string, type: "start_immediately" | "queue_after_active") =>
      dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: commandId(),
        threadId,
        messageId: MessageId.make(crypto.randomUUID()),
        text,
        attachments: [],
        modelSelection,
        dispatchMode: { type },
      });
    for (const [index, message] of example.messages.entries()) {
      yield* send(message, "start_immediately");
      const last = index === example.messages.length - 1;
      yield* settled(threadId, last && example.queued !== undefined);
    }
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
