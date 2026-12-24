#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export class SetupError extends Schema.TaggedError<SetupError, { readonly brand: unique symbol }>()(
  "SetupError",
  { message: Schema.String },
) {}
const problem = (message: string) => new SetupError({ message });
const validAlias = /^[a-z0-9][a-z0-9-]{0,47}$/;
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const projects = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        project_id: Schema.NonEmptyString,
        title: Schema.NonEmptyString,
      }),
    ),
  ),
);

const decodeWebsite = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      hosted: Schema.optional(Schema.Literal(true)),
      allow: Schema.String,
      projectId: Schema.NonEmptyString,
      account: Schema.NonEmptyString,
      url: Schema.String,
    }),
  ),
);

const run = Effect.fn("WebsiteAccess.run")(function* (name: string, args: readonly string[]) {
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
      name === "zenity" && code === 1 ? "" : "Could not complete website setup.",
    );
  return out.trim();
}, Effect.scoped);

const dialog = (execute: typeof run, ...args: string[]) =>
  execute("zenity", [
    "--title=T4 Website Access",
    "--width=480",
    ...(["--list", "--entry"].includes(args[0] ?? "") ? [] : ["--no-markup"]),
    ...args,
  ]);

const profileFor = Effect.fn("WebsiteAccess.profile")(function* (
  site: string,
  projectId: string,
  account: string,
  origin: string,
) {
  const path = yield* Path.Path;
  const identity = yield* encode([projectId, account, origin]);
  const digest = yield* Effect.promise(() =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity)),
  );
  return path.join(site, Buffer.from(digest).toString("hex"));
});

export const manageWebsite = Effect.fn("WebsiteAccess.manage")(function* (
  state: string,
  chrome: string,
  execute: typeof run = run,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ask = (...args: string[]) => dialog(execute, ...args);
  const base = path.join(state, "server-browser", "website-grants");
  yield* fs.makeDirectory(base, { recursive: true, mode: 0o700 });
  const rows = yield* projects(
    (yield* execute("sqlite3", [
      "-readonly",
      "-json",
      path.join(state, "statev2.sqlite"),
      "select project_id,title from projection_projects where deleted_at is null and archived_at is null order by title",
    ])) || "[]",
  );
  const active = new Map<string, string>();
  const paused: string[] = [];
  for (const alias of yield* fs.readDirectory(base)) {
    if (!validAlias.test(alias)) continue;
    const file = path.join(base, alias, "grant.json");
    if (yield* fs.exists(file)) {
      const result = yield* fs
        .readFileString(file)
        .pipe(Effect.flatMap(decodeWebsite), Effect.result);
      const access = result._tag === "Success" ? result.success : undefined;
      const mode =
        access?.allow === "snapshot"
          ? "one page"
          : access?.allow === "read"
            ? "read site"
            : access?.allow === "supervised"
              ? "review forms"
              : "unknown";
      active.set("Revoke " + alias + " · " + mode + (access?.hosted ? " + Muse" : ""), alias);
    } else if (yield* fs.exists(path.join(base, alias, "paused.json"))) paused.push(alias);
  }
  const action = yield* ask(
    "--list",
    "--column=Website profiles",
    "--text=Choose a website to add or manage. Only approved projects can use a signed-in profile.",
    "Add website",
    ...active.keys(),
    ...paused.map((a) => "Manage " + a),
  );
  if (active.has(action)) {
    const alias = active.get(action)!;
    yield* ask(
      "--question",
      "--default-cancel",
      "--ok-label=Revoke",
      "--text=Stop all agents from using site:" +
        alias +
        "? The local browser profile stays signed in.",
    );
    yield* fs.rename(path.join(base, alias, "grant.json"), path.join(base, alias, "paused.json"));
    return;
  }

  const chooseAccess = Effect.fn("WebsiteAccess.choose")(function* (
    title: string,
    account: string,
    url: URL,
  ) {
    const choice = yield* ask(
      "--list",
      "--column=Agent access",
      "--text=" + title + " · " + account + "\n" + url.href,
      "Private",
      "Only this page",
      "Read pages on this site",
      "Review form submissions",
    );
    if (choice === "Private") return { allow: "private" } as const;
    const supervised = choice === "Review form submissions";
    if (!supervised && choice !== "Only this page" && choice !== "Read pages on this site")
      return yield* problem("No sharing option selected.");
    const read = choice === "Read pages on this site";
    yield* ask(
      "--question",
      "--default-cancel",
      "--ok-label=Allow access",
      "--text=Allow agents in " +
        title +
        " to read " +
        (read || supervised ? "pages across " + url.origin : "only " + url.href) +
        " as " +
        account +
        "?" +
        (supervised
          ? "\n\nAgents can follow links, load pages and fill out standard HTML forms. Some sites change data on GET requests. Each form submission needs your separate approval here on this host."
          : read
            ? "\n\nThis permits scripts, links and GET requests anywhere on this origin. Some sites change data even on GET requests."
            : "\n\nOnly a static HTML snapshot is available.") +
        "\n\nAnyone with full operating system access may also access the local profile.",
    );
    if (supervised) return { allow: "supervised" } as const;
    const allow = read ? ("read" as const) : ("snapshot" as const);
    const audience = yield* ask(
      "--list",
      "--column=Share the starting page",
      "--text=Choose whether agents in this project can also share this page with your personal Muse on request.",
      "Keep Muse off",
      "Allow Muse",
    );
    if (audience === "Keep Muse off") return { allow };
    if (audience !== "Allow Muse") return yield* problem("No sharing option selected.");
    yield* ask(
      "--question",
      "--default-cancel",
      "--ok-label=Allow Muse",
      "--text=Allow agents in " +
        title +
        " to send text from " +
        url.href +
        " as " +
        account +
        " to your personal Muse on request? This can include private data. Muse may remember it across chats. Revoking stops new requests but cannot recall sent text.",
    );
    return { allow, hosted: true } as const;
  });
  const launch = Effect.fn("WebsiteAccess.launch")(function* (profile: string, url: URL) {
    yield* execute(chrome, [
      "--user-data-dir=" + profile,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-mode",
      "--disable-sync",
      url.href,
    ]);
  });
  if (action.startsWith("Manage ") && paused.includes(action.slice(7))) {
    const alias = action.slice(7);
    const site = path.join(base, alias);
    const file = path.join(site, "paused.json");
    const saved = yield* decodeWebsite(yield* fs.readFileString(file));
    const project = rows.find((r) => r.project_id === saved.projectId);
    const url = URL.parse(saved.url);
    if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
      return yield* problem("Invalid saved address.");
    const choice = yield* ask(
      "--list",
      "--column=Private website",
      "--text=" + alias + " · " + saved.account + " · " + url.origin,
      "Open privately",
      ...(project ? ["Grant access"] : []),
      "Remove profile",
    );
    if (choice === "Remove profile") {
      yield* ask(
        "--question",
        "--default-cancel",
        "--ok-label=Remove",
        "--text=Delete the local browser profile for " +
          alias +
          " and all of its site data? This cannot be undone.",
      );
      yield* fs.remove(site, { recursive: true });
    } else if (choice === "Open privately") {
      const profile = yield* profileFor(site, saved.projectId, saved.account, url.origin);
      if (!(yield* fs.exists(profile))) return yield* problem("This browser profile is missing.");
      yield* launch(profile, url);
    } else if (project && choice === "Grant access") {
      const access = yield* chooseAccess(project.title, saved.account, url);
      if (access.allow !== "private") {
        yield* fs.writeFileString(
          file,
          yield* encode({
            projectId: saved.projectId,
            account: saved.account,
            url: saved.url,
            ...access,
          }),
          { mode: 0o600 },
        );
        yield* fs.rename(file, path.join(site, "grant.json"));
      }
    }
    return;
  }
  if (action !== "Add website") return;
  if (!rows.length) return yield* problem("Create a project in T4 first.");
  const index = yield* ask(
    "--list",
    "--column=ID",
    "--column=Project",
    "--hide-column=1",
    "--print-column=1",
    "--text=Choose the project whose agents may read this page.",
    ...rows.flatMap((p, i) => [String(i + 1), p.title.replace(/^-/, " —")]),
  );
  const project = rows[Number(index) - 1];
  if (!project) return;
  const alias = yield* ask(
    "--entry",
    "--text=Give the site a new name using lowercase letters, digits and hyphens.",
  );
  if (!validAlias.test(alias) || (yield* fs.exists(path.join(base, alias))))
    return yield* problem("Choose a new site name of up to 48 characters.");
  const account = yield* ask(
    "--entry",
    "--text=Account label for this isolated browser. Do not enter a password.",
  );
  if (!account || account.length > 80) return yield* problem("Use a short account label.");
  const raw = yield* ask(
    "--entry",
    "--text=Exact HTTPS page to share after signing in. Exclude private links, query strings and fragments.",
  );
  const url = URL.parse(raw);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    raw.includes("?") ||
    raw.includes("#") ||
    raw.length > 1024
  )
    return yield* problem("Enter a direct HTTPS page without credentials, query or fragment.");
  const projectId = project.project_id;
  // A pending sign-in has no addressable alias. Publish the entire directory in one rename.
  const pending = yield* fs.makeTempDirectoryScoped({ directory: base, prefix: ".setup-" });
  const site = path.join(pending, "site");
  const profile = yield* profileFor(site, projectId, account, url.origin);
  yield* fs.makeDirectory(profile, { recursive: true, mode: 0o700 });
  yield* ask(
    "--info",
    "--text=Sign in privately as " +
      account +
      " in the new browser. Close that window when finished. Access remains off until you confirm.",
  );
  yield* launch(profile, url);
  const access = yield* chooseAccess(project.title, account, url);
  yield* fs.writeFileString(
    path.join(site, access.allow === "private" ? "paused.json" : "grant.json"),
    yield* encode({ ...access, projectId, account, url: url.href }),
    { mode: 0o600 },
  );
  yield* fs.rename(site, path.join(base, alias));
  if (access.allow === "private") return;
  yield* ask(
    "--info",
    "--text=Access enabled for " +
      project.title +
      ". Ask the agent to open profile site:" +
      alias +
      " and take a snapshot. Return here to revoke access.",
  );
}, Effect.scoped);

const command = Command.make(
  "website-access",
  { state: Flag.String("state"), chrome: Flag.String("chrome") },
  ({ state, chrome }) =>
    manageWebsite(state, chrome).pipe(
      Effect.catchTags({
        SetupError: ({ message }) =>
          message ? dialog(run, "--error", "--text=" + message).pipe(Effect.asVoid) : Effect.void,
      }),
    ),
);
if (import.meta.main)
  Command.run(command, { version: "0.1.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
