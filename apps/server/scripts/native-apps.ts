#!/usr/bin/env node
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import {
  actions,
  decodeGrant,
  encodeGrant,
  filename,
  labels,
  type grant,
} from "../src/nativeApps/grants.ts";

class SetupError extends Schema.TaggedError<SetupError, { readonly brand: unique symbol }>()(
  "SetupError",
  {
    message: Schema.String,
  },
) {}
const problem = (message: string) => new SetupError({ message });
const projects = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ project_id: Schema.NonEmptyString, title: Schema.NonEmptyString }),
    ),
  ),
);
const run = Effect.fn("NativeApps.command")(function* (name: string, args: readonly string[]) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const proc = yield* spawner.spawn(
    ChildProcess.make(name, args, { stdin: "ignore", stderr: "ignore" }),
  );
  const [out, code] = yield* Effect.all(
    [proc.stdout.pipe(Stream.decodeText(), Stream.mkString), proc.exitCode],
    { concurrency: "unbounded" },
  );
  if (code !== 0)
    return yield* problem(
      name === "/usr/bin/zenity" && code === 1 ? "" : "Could not load native app settings.",
    );
  return out.trim();
}, Effect.scoped);

const safe = (text: string) =>
  text
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

export const manageNativeApps = Effect.fn("NativeApps.manage")(function* (
  state: string,
  execute: typeof run = run,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ask = (...args: string[]) =>
    execute("/usr/bin/zenity", ["--title=T4 Native Apps", "--width=560", ...args]);
  const pick = (prompt: string, options: readonly string[]) =>
    ask(
      "--list",
      "--column=ID",
      "--hide-column=1",
      "--print-column=1",
      "--column=Access",
      "--text=" + prompt,
      ...options.flatMap((opt, i) => [String(i), safe(opt)]),
    ).pipe(Effect.map(Number));
  const directory = path.join(state, "native-apps");
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  const active: (typeof grant.Type)[] = [];
  for (const file of yield* fs.readDirectory(directory)) {
    if (!file.endsWith(".json")) continue;
    const saved = yield* fs.readFileString(path.join(directory, file)).pipe(
      Effect.flatMap(decodeGrant),
      Effect.orElseSucceed(() => undefined),
    );
    if (saved && file === filename(saved.projectId, saved.action)) active.push(saved);
  }
  const choice = yield* pick(
    "Each request needs your approval on this computer. Revoke an action to stop it immediately.",
    [
      "Allow a new action",
      ...active.map(
        (item) => "Revoke · " + item.title + " · " + labels[item.action] + " · " + item.projectId,
      ),
    ],
  );
  if (choice !== 0) {
    const item = active[choice - 1];
    if (!item) return yield* problem("");
    const file = path.join(directory, filename(item.projectId, item.action));
    yield* ask(
      "--question",
      "--no-markup",
      "--default-cancel",
      "--ok-label=Revoke",
      "--text=Revoke " +
        labels[item.action] +
        " for " +
        item.title +
        " (" +
        item.projectId +
        ") and stop any open request?",
    );
    const current = yield* decodeGrant(yield* fs.readFileString(file));
    if (current.id !== item.id) return yield* problem("Access changed. Open T4 Native Apps again.");
    yield* fs.remove(file);
    return;
  }
  const rows = yield* projects(
    (yield* execute("sqlite3", [
      "-readonly",
      "-json",
      path.join(state, "statev2.sqlite"),
      "select project_id,title from projection_projects where deleted_at is null and archived_at is null order by title",
    ])) || "[]",
  );
  if (!rows.length) return yield* problem("Create a project in this T4 environment first.");
  const project =
    rows[
      yield* pick(
        "Which project's local agents can request access?",
        rows.map((row) => row.title + " · " + row.project_id),
      )
    ];
  if (!project) return yield* problem("");
  const available = actions.filter(
    (action) =>
      !active.some((item) => item.action === action && item.projectId === project.project_id),
  );
  if (!available.length) return yield* problem("This project already has all available actions.");
  const selected =
    available[
      yield* pick(
        "Select one app and action.",
        available.map((action) => labels[action]),
      )
    ];
  if (!selected) return yield* problem("");
  if (selected === "calculator" && !(yield* fs.exists("/usr/bin/kcalc")))
    return yield* problem("KCalc is unavailable. Open your calculator manually.");
  const title = project.title.replace(/[\p{Cf}\p{Cc}]/gu, " ");
  yield* ask(
    "--question",
    "--no-markup",
    "--default-cancel",
    "--ok-label=Allow requests",
    "--text=Allow local agents in " +
      title +
      " (" +
      project.project_id +
      ") to request this action?\n\n" +
      labels[selected] +
      "\n\nYou review each request before it runs. Return here to revoke access.",
  );
  const file = path.join(directory, filename(project.project_id, selected));
  yield* fs.writeFileString(
    file,
    yield* encodeGrant({
      id: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
      title,
      projectId: project.project_id,
      action: selected,
    }),
    { flag: "wx", mode: 0o600 },
  );
  yield* ask(
    "--info",
    "--no-markup",
    "--text=Access saved. Start a new T4 thread in " +
      title +
      " and ask the agent to use " +
      labels[selected] +
      ".",
  );
});

const command = Command.make("native-apps", { state: Flag.String("state") }, ({ state }) =>
  manageNativeApps(state).pipe(
    Effect.catchTags({
      SetupError: ({ message }) =>
        message
          ? run("/usr/bin/zenity", [
              "--error",
              "--title=T4 Native Apps",
              "--no-markup",
              "--text=" + message,
            ]).pipe(Effect.asVoid)
          : Effect.void,
    }),
  ),
);
if (import.meta.main)
  Command.run(command, { version: "0.1.0" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    NodeRuntime.runMain,
  );
