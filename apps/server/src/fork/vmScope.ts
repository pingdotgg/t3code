/* oxlint-disable effecttsgo/node-builtin-import -- reads root route file and validates host paths synchronously */
/**
 * A project's agents in its own microVM (fork/adr/0005; FORK.md, "A project's microVM"): the server's AgentScope, with root's
 * route file over it, read at each launch. In a routed project's repository, Invincible-Agent runs in the project's VM, no
 * other agent runs, and a terminal runs as the route says. A route that can't be taken refuses: never the host.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  AgentScope,
  type AgentScopeCommand,
  type AgentScopeShape,
} from "@t3tools/shared/AgentScope";
import { TextGenerationError } from "@t3tools/contracts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as AgentScopeLive from "../process/agentScope.ts";

const PYTHON = "/usr/bin/python3";
const REFUSED = 78;
const READ_MAX = 1 << 20;
// The agent a route runs, as invincibleAgent.ts names its launches, and the one provider whose sessions open in a routed
// project, the ACP registry's (ACP_REGISTRY_PROVIDER in its adapter, unexported): there, each launch decides.
const ROUTED_AGENT = "invincible-agent";
const ROUTED_DRIVER = "acpRegistry";
const OTHER_AGENTS = "this project runs agents in its microVM; only Invincible-Agent is routed yet";
const TERMINAL_NOTICE =
  "invz-vm: this terminal runs on the host, not in the project's microVM, as the project's route allows";

const plainPath = (value: string) =>
  NodePath.isAbsolute(value) && !value.includes("\0") && NodePath.normalize(value) === value;

const AbsolutePath = Schema.String.check(
  Schema.makeFilter(plainPath, { expected: "an absolute path, as normalized" }),
);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const VariableName = Schema.String.check(Schema.isPattern(NAME));
// A submodule's name as git keeps its folder under .git/modules: path parts, none empty, . or ..
const ModuleName = Schema.String.check(
  Schema.makeFilter(
    (name: string) =>
      !name.includes("\0") &&
      name.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    { expected: "a submodule's name: path parts, none of them empty, . or .." },
  ),
);
// A record drops a key its key schema refuses, where a variable that can't be named must refuse the file.
const Variables = Schema.Record(Schema.String, Schema.String).check(
  Schema.makeFilter(
    (env: Record<string, string>) => Object.keys(env).every((key) => NAME.test(key)),
    {
      expected: "variables named with letters, digits and _",
    },
  ),
);
// As fork/ultra/vm/client.py takes them: the command in the VM, its environment, and the server's variables it passes.
const Route = Schema.Struct({
  project: AbsolutePath,
  argv: Schema.NonEmptyArray(
    Schema.String.check(
      Schema.makeFilter((arg: string) => !arg.includes("\0"), { expected: "no NUL" }),
    ),
  ),
  env: Schema.optional(Variables),
  pass: Schema.optional(Schema.Array(VariableName)),
  /** A person's terminal in the project: on the host, saying so, or refused (when left out). */
  terminals: Schema.optional(Schema.Literals(["host", "refuse"])),
  /** The MCP servers, by name, its agent's session is given ("t3-code" is T3's own): none, when left out. */
  mcp: Schema.optional(
    Schema.Array(
      Schema.String.check(
        Schema.makeFilter((name: string) => name !== "" && !name.includes("\0"), {
          expected: "an MCP server's name",
        }),
      ),
    ),
  ),
  /** What of .git the VM can write that the host's git may still read: none of it, when left out (hostGit.ts). */
  gitAllow: Schema.optional(
    Schema.Struct({
      worktreeConfig: Schema.optional(Schema.Boolean),
      submodules: Schema.optional(Schema.Array(ModuleName)),
    }),
  ),
});
const RouteFile = Schema.Struct({
  client: AbsolutePath,
  socket: AbsolutePath,
  routes: Schema.Array(Route),
});
const decodeRouteFile = Schema.decodeUnknownExit(Schema.fromJsonString(RouteFile));

export interface Routed {
  readonly project: string;
  readonly worktrees: string;
  /** The project's own git directory, its common one: what its worktrees, wherever they are, name. */
  readonly git: string;
  readonly terminals: "host" | "refuse";
  readonly mcp: ReadonlyArray<string>;
  readonly gitAllow: {
    readonly worktreeConfig: boolean;
    readonly submodules: ReadonlyArray<string>;
  };
}

export type Routes =
  | { readonly kind: "off" }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "on"; readonly client: string; readonly routes: ReadonlyArray<Routed> };

/** Whole names: `/p/a` holds `/p/a/b`, never `/p/ab`. Both paths real ones, so no `..` or link is left in either. */
export const inside = (path: string, folder: string) =>
  path === folder || path.startsWith(folder === "/" ? "/" : `${folder}/`);

/** `path` as the kernel finds it: each link followed where it is, a `..` from where one led, in the case its volume keeps. */
export const real = (path: string) => {
  try {
    return NodeFS.realpathSync.native(path);
  } catch {
    return null;
  }
};

/**
 * Why `folder` and each folder above it, to `top`, isn't root's alone (or `owner`'s), or null. `top` is / but in tests,
 * whose folders above their own tree may be anyone's: Ultra runs them in a user namespace, where root's files are nobody's.
 */
function trustedFolders(folder: string, owner: number, what: string, top: string): string | null {
  for (let at = folder; ; at = NodePath.dirname(at)) {
    const stat = NodeFS.lstatSync(at);
    if (!stat.isDirectory()) return `${at}, above ${what}, isn't a folder`;
    if (stat.uid !== 0 && stat.uid !== owner) return `the folder ${at} above ${what} isn't root's`;
    // A sticky folder of root's (/tmp) lets no one else rename or remove what isn't theirs.
    const sticky = (stat.mode & 0o1000) !== 0 && stat.uid === 0;
    if ((stat.mode & 0o022) !== 0 && !sticky) {
      return `the folder ${at} above ${what} is root's, but others can write it`;
    }
    if (at === top || at === "/") return null;
  }
}

/**
 * `path`, root's alone and every folder above it, opened once with no link followed, and checked and read through that
 * descriptor, so no swap after a check is what is read. Its text, or that it isn't there, or why it can't be taken.
 */
function rootsFile(
  path: string,
  owner: number,
  what: string,
  top: string,
): { readonly text: string } | { readonly missing: true } | { readonly refused: string } {
  let folder: string;
  try {
    folder = NodeFS.realpathSync(NodePath.dirname(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { missing: true };
    return { refused: `${what} ${path} can't be read: ${String(error)}` };
  }
  // A link on the way would be checked only where it leads, and whoever can write its folder could swap it.
  if (folder !== NodePath.dirname(path)) {
    return {
      refused: `${what} ${path} isn't named by its real path, ${NodePath.join(folder, NodePath.basename(path))}`,
    };
  }
  const problem = trustedFolders(folder, owner, what, top);
  if (problem !== null) return { refused: problem };
  let fd: number;
  try {
    fd = NodeFS.openSync(
      NodePath.join(folder, NodePath.basename(path)),
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { missing: true };
    if (code === "ELOOP") return { refused: `${what} ${path} isn't a regular file` };
    return { refused: `${what} ${path} can't be read: ${String(error)}` };
  }
  try {
    const stat = NodeFS.fstatSync(fd);
    if (!stat.isFile()) return { refused: `${what} ${path} isn't a regular file` };
    if (stat.uid !== owner) return { refused: `${what} ${path} isn't root's` };
    if ((stat.mode & 0o022) !== 0) {
      return { refused: `${what} ${path} is root's, but others can write it` };
    }
    if (stat.size > READ_MAX) return { refused: `${what} ${path} is larger than it may be` };
    return { text: NodeFS.readFileSync(fd, "utf8") };
  } finally {
    NodeFS.closeSync(fd);
  }
}

/** A small file's text, or null where there is none to read. */
export const small = (path: string) => {
  let fd: number;
  try {
    // Never waits: a FIFO opened so returns at once, and is no file to read.
    fd = NodeFS.openSync(
      path,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK | NodeFS.constants.O_NOFOLLOW,
    );
  } catch {
    return null;
  }
  try {
    if (!NodeFS.fstatSync(fd).isFile()) return null;
    // At most a byte more than may be kept, whatever the file does after the check: more is none to read.
    const buffer = Buffer.alloc(4097);
    const read = NodeFS.readSync(fd, buffer, 0, buffer.length, 0);
    return read > 4096 ? null : buffer.toString("utf8", 0, read);
  } catch {
    return null;
  } finally {
    NodeFS.closeSync(fd);
  }
};

/**
 * The folder holding the `.git` git would find for a folder outside every routed project, resolved, with no link in or
 * under a `.git` followed: a `.git` file's gitdir is read as text. One in a routed project's folders but outside its
 * `.git`, as written or resolved, the VM could have made, or had the host's git write: ambiguous, saying why, as is
 * what can't be told. Null where there's no `.git`, or its gitdir isn't called `.git`.
 */
function repositoryOf(
  start: string,
  routes: ReadonlyArray<Routed>,
): { readonly holder: string } | { readonly ambiguous: string } | null {
  for (let at = start; ; at = NodePath.dirname(at)) {
    const dotgit = NodePath.join(at, ".git");
    let stat: NodeFS.Stats | null = null;
    try {
      stat = NodeFS.lstatSync(dotgit);
    } catch {
      // No .git here: git looks in the folder above.
    }
    if (stat !== null) {
      if (stat.isSymbolicLink()) return { ambiguous: `${dotgit} is a symlink` };
      if (stat.isDirectory()) return { holder: at };
      if (!stat.isFile()) return { ambiguous: `${dotgit} is neither a file nor a folder` };
      const named = /^gitdir: (.+)$/m.exec(small(dotgit) ?? "")?.[1]?.trim();
      if (named === undefined) return { ambiguous: `${dotgit} names no gitdir` };
      const gitdir = NodePath.resolve(at, named);
      const made = [gitdir, real(gitdir)].flatMap((path) =>
        routes.filter(
          ({ project, worktrees, git }) =>
            path !== null &&
            ((inside(path, project) && !inside(path, git)) || inside(path, worktrees)),
        ),
      )[0];
      if (made !== undefined) {
        return {
          ambiguous: `${dotgit} names a gitdir, ${gitdir}, in ${made.project}'s folders but outside its .git, which its VM could have made`,
        };
      }
      const parts = gitdir.split("/");
      const index = parts.indexOf(".git");
      if (index < 0) return null;
      const folder = parts.slice(0, index).join("/") || "/";
      const holder = real(folder);
      if (holder === null)
        return { ambiguous: `${dotgit} names a gitdir in ${folder}, which can't be resolved` };
      return { holder };
    }
    if (at === "/") return null;
  }
}

const refused = (reason: string): Routes => ({ kind: "refused", reason });

export function loadRoutes(routeFile: string, owner: number, top = "/"): Routes {
  if (!plainPath(routeFile)) return refused(`the route file ${routeFile} isn't an absolute path`);
  const file = rootsFile(routeFile, owner, "the route file", top);
  if ("missing" in file) {
    return refused(
      `INVAPP_VM_ROUTE names ${routeFile}, which isn't there: no agent starts until it is, with routes, or with "routes": [] for none`,
    );
  }
  if ("refused" in file) return refused(file.refused);
  const decoded = decodeRouteFile(file.text);
  if (decoded._tag === "Failure") {
    const why = Cause.pretty(decoded.cause).split("\n").slice(0, 4).join(" ").slice(0, 400);
    return refused(`the route file ${routeFile} can't be read as routes: ${why}`);
  }
  if (decoded.value.routes.length === 0) return { kind: "off" };
  const routes: Array<Routed> = [];
  for (const { project, terminals, mcp, gitAllow } of decoded.value.routes) {
    const there = real(project);
    if (there === null)
      return refused(`the route for ${project} can't be resolved: no such folder`);
    if (there !== project) return refused(`the route for ${project} isn't its real path, ${there}`);
    const worktrees = NodePath.join(
      NodePath.dirname(project),
      ".worktrees",
      NodePath.basename(project),
    );
    const made = real(worktrees);
    if (made !== null && made !== worktrees) {
      return refused(`the worktrees ${worktrees} of ${project} isn't its real path, ${made}`);
    }
    const clash = routes.find((known) =>
      [known.project, known.worktrees].some((theirs) =>
        [project, worktrees].some((ours) => inside(ours, theirs) || inside(theirs, ours)),
      ),
    );
    if (clash !== undefined) {
      return refused(
        `the routes for ${clash.project} and ${project} overlap: a launch in both would take one by chance`,
      );
    }
    // Its repository is its own .git, a folder: not a link, nor a file naming another's, which the VM could make.
    const git = NodePath.join(project, ".git");
    let stat: NodeFS.Stats | null = null;
    try {
      stat = NodeFS.lstatSync(git);
    } catch {
      return refused(`the route for ${project} isn't a git repository: it has no .git`);
    }
    if (stat.isSymbolicLink()) return refused(`the route for ${project}: its .git is a symlink`);
    if (!stat.isDirectory()) return refused(`the route for ${project}: its .git isn't a folder`);
    routes.push({
      project,
      worktrees,
      git,
      terminals: terminals ?? "refuse",
      mcp: mcp ?? [],
      gitAllow: {
        worktreeConfig: gitAllow?.worktreeConfig ?? false,
        submodules: gitAllow?.submodules ?? [],
      },
    });
  }
  const client = rootsFile(decoded.value.client, owner, "the client", top);
  if ("missing" in client) return refused(`the client ${decoded.value.client} isn't there`);
  if ("refused" in client) return refused(client.refused);
  return { kind: "on", client: decoded.value.client, routes };
}

/**
 * The route whose project a real folder is in: its project or worktrees folder, which its VM reaches, or another worktree
 * of its repository, wherever it is (a thread's, under the server's home), which its VM doesn't. Null where it's no
 * routed project's; why, where that can't be told.
 */
function placeOf(
  at: string,
  routes: ReadonlyArray<Routed>,
): { readonly route: Routed; readonly reachable: boolean } | { readonly ambiguous: string } | null {
  const byFolder = routes.find(
    ({ project, worktrees }) => inside(at, project) || inside(at, worktrees),
  );
  if (byFolder !== undefined) return { route: byFolder, reachable: true };
  const repository = repositoryOf(at, routes);
  if (repository === null || "ambiguous" in repository) return repository;
  const route = routes.find(({ project }) => repository.holder === project);
  return route === undefined ? null : { route, reachable: false };
}

/**
 * Why `given` can't be placed by where it leads, walked as the kernel walks it: it has a `..`, or a link the walk follows
 * is in a routed project's folders, which its VM could have made. A link elsewhere (the zone's own, above them) is
 * followed, and its text walked the same way. Null where there's none.
 */
export function linkedIn(given: string, routes: ReadonlyArray<Routed>): string | null {
  if (given.split("/").includes("..")) {
    return `the folder ${given} has a .. in it, which the kernel takes from wherever a link before it leads`;
  }
  const names = NodePath.resolve(given).split("/").reverse();
  let here = "/";
  for (let links = 0; names.length > 0;) {
    const name = names.pop()!;
    if (name === "" || name === ".") continue;
    if (name === "..") {
      here = NodePath.dirname(here);
      continue;
    }
    const path = NodePath.join(here, name);
    let text: string;
    try {
      if (!NodeFS.lstatSync(path).isSymbolicLink()) {
        here = path;
        continue;
      }
      text = NodeFS.readlinkSync(path);
    } catch {
      // Nothing there for the kernel to follow either.
      return null;
    }
    const folder = real(here) ?? here;
    const route = routes.find(
      ({ project, worktrees }) => inside(folder, project) || inside(folder, worktrees),
    );
    if (route !== undefined) {
      return `the folder ${given} goes through ${route.project}'s folders, and has a link in it, which its VM could have made: ${path}`;
    }
    if (++links > 40) return `the folder ${given} has more links in it than the kernel follows`;
    if (text.startsWith("/")) here = "/";
    names.push(...text.split("/").reverse());
  }
  return null;
}

/** A launch that fails at once, saying why on stderr: what a route that can't be taken gives in place of the agent. */
const refusal = (reason: string): AgentScopeCommand => ({
  command: "/bin/sh",
  args: ["-c", `printf 'invz-vm: %s\\n' "$1" >&2; exit ${REFUSED}`, "invz-vm", reason],
});

/**
 * `inner`, with `routeFile`'s routes (fork/adr/0005): Invincible-Agent's ACP launches in a routed project or its worktrees
 * folder run as the zone's client under `inner`'s scope, and the rest in a routed repository are refused, but for terminals
 * the route keeps on the host. `owner` is root's uid, which the files and the folders above them must have, up to `top`
 * (/): both root's and / but in tests. Null `routeFile` is `inner` as it is.
 */
export function vmRouted(
  inner: AgentScopeShape,
  options: { readonly routeFile: string | null; readonly owner?: number; readonly top?: string },
): AgentScopeShape {
  const routeFile = options.routeFile;
  if (routeFile === null) return inner;
  const owner = options.owner ?? 0;
  const top = options.top ?? "/";
  return {
    ...inner,
    wrap: (input) =>
      Effect.suspend(() => {
        const kind =
          input.name === "terminal"
            ? "terminal"
            : input.name !== "acp"
              ? null
              : input.agent === ROUTED_AGENT
                ? "routed"
                : "agent";
        // Other providers' launches carry no folder: their sessions are admitted, or not, by `admit`.
        if (kind === null) return inner.wrap(input);
        const routes = loadRoutes(routeFile, owner, top);
        if (routes.kind === "off") return inner.wrap(input);
        if (routes.kind === "refused") return Effect.succeed(refusal(routes.reason));
        if (input.cwd === undefined) {
          return Effect.succeed(
            refusal("the launch has no working folder, and this zone routes agents to VMs"),
          );
        }
        const at = real(input.cwd);
        if (at === null) {
          return Effect.succeed(
            refusal(
              `the launch's folder ${input.cwd} can't be resolved, and this zone routes agents to VMs`,
            ),
          );
        }
        const linked = linkedIn(input.cwd, routes.routes);
        if (linked !== null) {
          return Effect.succeed(refusal(`${linked}, and this zone routes agents to VMs`));
        }
        const place = placeOf(at, routes.routes);
        if (place === null) return inner.wrap(input);
        if ("ambiguous" in place) {
          return Effect.succeed(
            refusal(
              `${place.ambiguous}, and this zone routes agents to VMs: whose repository it is can't be told`,
            ),
          );
        }
        const { project, worktrees, terminals } = place.route;
        if (kind === "agent") return Effect.succeed(refusal(OTHER_AGENTS));
        if (kind === "terminal") {
          return terminals === "host"
            ? inner.wrap({
                ...input,
                command: "/bin/sh",
                args: [
                  "-c",
                  `printf '%s\\n' "$1"; shift; exec "$@"`,
                  "invz-vm",
                  TERMINAL_NOTICE,
                  input.command,
                  ...input.args,
                ],
              })
            : Effect.succeed(
                refusal(
                  `this project runs agents in its microVM, and its route keeps terminals off the host ("terminals": "host" keeps them)`,
                ),
              );
        }
        if (!place.reachable) {
          return Effect.succeed(
            refusal(
              `this worktree of ${project}, whose agents run in its microVM, is outside the folders its VM reaches: ${project} and ${worktrees}`,
            ),
          );
        }
        return Effect.map(
          inner.wrap({
            ...input,
            command: PYTHON,
            args: ["-I", routes.client, routeFile, project],
          }),
          // Its session's MCP servers carry their env and headers, T3's own its bearer: the route's alone go in.
          (launch) => ({ ...launch, mcpServers: place.route.mcp }),
        );
      }),
    admit: ({ cwd, driver }) =>
      Effect.sync(() => {
        const routes = loadRoutes(routeFile, owner, top);
        if (routes.kind === "off") return null;
        if (routes.kind === "refused") return routes.reason;
        // A session in no folder isn't a project's.
        if (cwd === null) return null;
        const at = real(cwd);
        if (at === null) {
          return `the session's folder ${cwd} can't be resolved, and this zone routes agents to VMs`;
        }
        const linked = linkedIn(cwd, routes.routes);
        if (linked !== null) return `${linked}, and this zone routes agents to VMs`;
        const place = placeOf(at, routes.routes);
        if (place === null) return null;
        if ("ambiguous" in place) {
          return `${place.ambiguous}, and this zone routes agents to VMs: whose repository it is can't be told`;
        }
        return driver === ROUTED_DRIVER ? null : OTHER_AGENTS;
      }),
  };
}

/** The route file the zone's unit names, or null: off. */
const zoneRouteFile = Effect.map(HostProcess.Environment, (env) => {
  // The built name, in source too: no rebrand touches a fork folder's file (fork/rebrand.ts, isRebranded).
  const named = env.INVAPP_VM_ROUTE?.trim();
  return named === undefined || named === "" ? null : named;
});

/** Root's uid, which the route file, its client and the folders above them must have: in tests, the test's own. */
export const RouteOwner = Context.Reference<number>("t3/fork/vmScope/RouteOwner", {
  defaultValue: () => 0,
});

/** Where the walk of the folders above them stops: /, but in tests their own tree (see trustedFolders). */
export const RouteTop = Context.Reference<string>("t3/fork/vmScope/RouteTop", {
  defaultValue: () => "/",
});

/**
 * The routed project `cwd` is, by the zone's route file, with its route file, its client, the real folder placed (`at`)
 * and whether its VM reaches it: none, or why it can't be told.
 */
export const routedProjectOf = Effect.fnUntraced(function* (cwd: string) {
  const routeFile = yield* zoneRouteFile;
  if (routeFile === null) return { kind: "unrouted" } as const;
  const routes = loadRoutes(routeFile, yield* RouteOwner, yield* RouteTop);
  if (routes.kind === "off") return { kind: "unrouted" } as const;
  if (routes.kind === "refused") return { kind: "refused", reason: routes.reason } as const;
  const at = real(cwd);
  if (at === null) {
    return {
      kind: "refused",
      reason: `${cwd} can't be resolved, and this zone routes agents to VMs`,
    } as const;
  }
  // A link the VM made would lead the call outside every route, as though no route named it.
  const linked = linkedIn(cwd, routes.routes);
  if (linked !== null) return { kind: "refused", reason: linked } as const;
  const place = placeOf(at, routes.routes);
  if (place === null) return { kind: "unrouted" } as const;
  if ("ambiguous" in place) {
    return {
      kind: "refused",
      reason: `${place.ambiguous}, and this zone routes agents to VMs: whose repository it is can't be told`,
    } as const;
  }
  return {
    kind: "routed",
    route: place.route,
    routeFile,
    client: routes.client,
    at,
    reachable: place.reachable,
  } as const;
});

/**
 * Why `cwd` is no place for what the server runs on the host with a project's own settings and instructions, by the
 * zone's route file: it's a routed project's, or whose it is can't be told. Null where it may run.
 */
export const hostWorkRefusal = Effect.fnUntraced(function* (cwd: string) {
  const place = yield* routedProjectOf(cwd);
  if (place.kind === "unrouted") return null;
  if (place.kind === "refused") return place.reason;
  return `${cwd} is ${place.route.project}'s, whose agents run in its microVM`;
});

/**
 * Why a thread's folders can't be one agent's, by the zone's route file: some are a routed project's, within its VM's
 * reach, and some aren't, so the agent, in the VM or on the host, would be given a folder of the other side. Null where
 * all are one routed project's, within its VM's reach, or none are; a thread of one folder is the AgentScope's to admit.
 */
export const threadFoldersRefusal = Effect.fnUntraced(function* (
  cwd: string,
  workspace:
    | {
        readonly folders: ReadonlyArray<{ readonly path: string }>;
        readonly extraRoots: ReadonlyArray<string>;
      }
    | undefined,
) {
  const folders = new Set([
    cwd,
    ...(workspace?.folders.map((folder) => folder.path) ?? []),
    ...(workspace?.extraRoots ?? []),
  ]);
  if (folders.size < 2) return null;
  const routeFile = yield* zoneRouteFile;
  if (routeFile === null) return null;
  const routes = loadRoutes(routeFile, yield* RouteOwner, yield* RouteTop);
  if (routes.kind === "off") return null;
  if (routes.kind === "refused") return routes.reason;
  const placed: Array<{
    readonly folder: string;
    readonly project: string | null;
    readonly reachable: boolean;
  }> = [];
  for (const folder of folders) {
    // A folder not there yet is placed where it would be.
    const place = placeOf(real(folder) ?? NodePath.resolve(folder), routes.routes);
    if (place !== null && "ambiguous" in place) {
      return `${place.ambiguous}, and this zone routes agents to VMs: whose repository it is can't be told`;
    }
    placed.push({
      folder,
      project: place === null ? null : place.route.project,
      reachable: place !== null && place.reachable,
    });
  }
  const routed = placed.find((one) => one.reachable) ?? placed.find((one) => one.project !== null);
  if (routed === undefined) return null;
  const apart = placed.find((one) => one.project !== routed.project || !one.reachable);
  if (apart === undefined) return null;
  return `${routed.folder} is ${routed.project}'s, whose agents run in its microVM, and ${apart.folder}, another of this thread's folders, isn't within its VM's reach: a thread's folders are all one routed project's, or none are`;
});

/**
 * `service`, refusing every text generation in a routed project: each runs a provider's CLI on the host in the project's
 * folder, with the project's own settings and instructions, which its VM writes, and tools that read the host's files.
 */
export function refusingTextGeneration(service: ProviderTextGeneration): ProviderTextGeneration {
  const refusing =
    <I extends { readonly cwd: string; readonly projectCwd?: string }, A>(
      operation: string,
      generate: (input: I) => Effect.Effect<A, TextGenerationError>,
    ) =>
    (input: I) =>
      Effect.gen(function* () {
        for (const folder of [input.cwd, input.projectCwd]) {
          const why = folder === undefined ? null : yield* hostWorkRefusal(folder);
          if (why !== null) {
            return yield* new TextGenerationError({
              operation,
              detail: `invz-vm: commit and PR text generation is off for projects that run agents in a microVM: ${why}`,
            });
          }
        }
        return yield* generate(input);
      });
  return {
    generateCommitMessage: refusing("generateCommitMessage", service.generateCommitMessage),
    generatePrContent: refusing("generatePrContent", service.generatePrContent),
    generateBranchName: refusing("generateBranchName", service.generateBranchName),
    generateThreadTitle: refusing("generateThreadTitle", service.generateThreadTitle),
    generateReviewGuide: refusing("generateReviewGuide", service.generateReviewGuide),
    generateTranscriptionPostProcessing: refusing(
      "generateTranscriptionPostProcessing",
      service.generateTranscriptionPostProcessing,
    ),
  };
}

/**
 * `below`, with the zone's routes: its AgentScope wrapped by `vmRouted`, which takes its place for every layer above.
 * `owner` is root's uid, and `top` /, but in tests.
 */
export const routing = <ROut, E, RIn>(below: Layer.Layer<ROut, E, RIn>, owner = 0, top = "/") =>
  Layer.effect(
    AgentScope,
    Effect.gen(function* () {
      const inner = yield* AgentScope;
      return vmRouted(inner, { routeFile: yield* zoneRouteFile, owner, top });
    }),
  ).pipe(Layer.provideMerge(below));

/** The server's AgentScope: upstream's (process/agentScope.ts), with the zone's routes. */
export const layer = routing(AgentScopeLive.layer);
