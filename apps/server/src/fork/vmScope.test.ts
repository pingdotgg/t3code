/* oxlint-disable effecttsgo/node-builtin-import -- VM scope test lays out route files and temp directories on disk */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type ServerProvider,
  type TextGenerationError,
  WorkspaceFoldersError,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import {
  AgentScope,
  type AgentScopeCommand,
  type AgentScopeShape,
} from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import { RouteOwner, RouteTop, routing, vmRouted } from "./vmScope.ts";

// The test's user stands in for root, and each world's own folder for /: Ultra runs these tests in a user namespace,
// where /tmp and every other folder of root's is nobody's.
const ME = process.getuid?.() ?? 0;
const IA = (version: string) =>
  `/home/invz-z/.invincible-app/tools/invincible-agent/${version}/node_modules/invincible-agent/dist/cli.js`;
const REPO = NodePath.resolve(import.meta.dirname, "../../../..");

/** The scope the server runs: here, one that marks what it was given, so the host's launch can be told apart. */
const host: AgentScopeShape = {
  wrap: ({ command, args }) => Effect.succeed({ command: `host:${command}`, args: [...args] }),
  oomKilled: () => Effect.succeed(false),
  stop: () => Effect.void,
  hold: () => Effect.void,
  kill: () => Effect.succeed(false),
  controlGroups: Effect.undefined,
  clear: () => Effect.void,
};

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();

function world() {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vm-scope-")));
  const projects = NodePath.join(root, "projects");
  const project = NodePath.join(projects, "web");
  NodeFS.mkdirSync(NodePath.join(projects, ".worktrees", "web", "bots", "run1"), {
    recursive: true,
  });
  NodeFS.mkdirSync(NodePath.join(project, "src"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(projects, "other"), { recursive: true });
  // A routed project is a repository: its worktrees are known by it, wherever they are.
  git(project, "init", "-q", "-b", "main");
  git(project, "commit", "-q", "--allow-empty", "-m", "base");
  const client = NodePath.join(root, "client.py");
  NodeFS.writeFileSync(client, "# the broker's client\n", { mode: 0o644 });
  const routeFile = NodePath.join(root, "vm-route.json");
  const writeRoutes = (routes: ReadonlyArray<unknown>, extra: Record<string, unknown> = {}) =>
    NodeFS.writeFileSync(
      routeFile,
      JSON.stringify({ client, socket: NodePath.join(root, "vm.sock"), routes, ...extra }),
      { mode: 0o644 },
    );
  writeRoutes([{ project, argv: ["invincible-agent", "acp"], env: {}, pass: [] }]);
  return { root, projects, project, client, routeFile, writeRoutes };
}

/** Invincible-Agent's ACP launch, as invincibleAgent.ts makes one; `overrides` makes it another's. */
const launch = (
  cwd: string | undefined,
  overrides: Partial<{ command: string; name: string; args: string[]; agent: string | null }> = {},
) => ({
  command: overrides.command ?? "/opt/invz-z/node/bin/node",
  args: overrides.args ?? [IA("0.2.0"), "acp"],
  name: overrides.name ?? "acp",
  threadId: "thread-1",
  ...(overrides.agent === null ? {} : { agent: overrides.agent ?? "invincible-agent" }),
  ...(cwd === undefined ? {} : { cwd }),
});

/** Refused: a launch that runs nothing of the agent's, on the host or under its scope, and fails at once saying why. */
const refusedWith = (result: AgentScopeCommand, why: RegExp) => {
  assert.equal(result.command, "/bin/sh", `not refused: ${JSON.stringify(result)}`);
  const ran = NodeChildProcess.spawnSync(result.command, [...result.args], { encoding: "utf8" });
  assert.equal(ran.status, 78);
  assert.equal(ran.stdout, "");
  assert.match(ran.stderr, /^invz-vm: /);
  assert.match(ran.stderr, why);
};

const OTHER_AGENTS = /only Invincible-Agent is routed yet/;

/** The scope's refusal of a session, if it has a say: with no route file named it is the inner scope, which hasn't. */
const admitOf = (
  scope: AgentScopeShape,
  input: { readonly threadId: string; readonly cwd: string | null; readonly driver: string },
) => (scope.admit === undefined ? Effect.succeed(null) : scope.admit(input));

// Zones run on Linux: these launches' refusals run /bin/sh, and the route's files go by POSIX owners and modes. The
// source checks at the end hold on every platform.
const onPosix = it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32");

// Whether this machine's temp volume takes a name in another case for the same one (APFS's default).
const CASE_FOLDS = (() => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vm-scope-case-"));
  NodeFS.writeFileSync(NodePath.join(folder, "a"), "");
  const folds = NodeFS.existsSync(NodePath.join(folder, "A"));
  NodeFS.rmSync(folder, { recursive: true, force: true });
  return folds;
})();

describe("a project's agents in its microVM", () => {
  onPosix("no route file named, or routes [], is every launch as it was", () =>
    Effect.gen(function* () {
      const w = world();
      const launches = [
        launch(w.project),
        launch(w.project, { command: "claude", args: ["--acp"], agent: null }),
        launch(w.project, { name: "terminal", command: "/bin/zsh", args: ["-l"], agent: null }),
      ];
      w.writeRoutes([]);
      for (const scope of [
        vmRouted(host, { routeFile: null }),
        vmRouted(host, { routeFile: w.routeFile, owner: ME, top: w.root }),
      ]) {
        for (const one of launches) {
          assert.deepStrictEqual(yield* scope.wrap(one), yield* host.wrap(one));
        }
        assert.isNull(
          yield* admitOf(scope, { threadId: "t", cwd: w.project, driver: "claudeAgent" }),
        );
      }
      // Routes for other projects leave their launches as they were too.
      w.writeRoutes([{ project: w.project, argv: ["invincible-agent", "acp"] }]);
      const routed = vmRouted(host, { routeFile: w.routeFile, owner: ME, top: w.root });
      const other = NodePath.join(w.projects, "other");
      for (const one of [
        launch(other),
        launch(other, { command: "claude", args: ["--acp"], agent: null }),
        launch(other, { name: "terminal", command: "/bin/zsh", args: ["-l"], agent: null }),
      ]) {
        assert.deepStrictEqual(yield* routed.wrap(one), yield* host.wrap(one));
      }
      assert.isNull(yield* admitOf(routed, { threadId: "t", cwd: other, driver: "claudeAgent" }));
      assert.isNull(yield* admitOf(routed, { threadId: "t", cwd: null, driver: "claudeAgent" }));
    }),
  );

  onPosix(
    "Invincible-Agent's ACP launch in a routed project or its worktrees runs through the zone's client, overridden or not",
    () =>
      Effect.gen(function* () {
        const w = world();
        const routed = vmRouted(host, { routeFile: w.routeFile, owner: ME, top: w.root });
        const toClient = {
          command: "host:/usr/bin/python3",
          args: ["-I", w.client, w.routeFile, w.project],
          // Its session gets no MCP server but those its route names: none here.
          mcpServers: [],
        };
        // Another name for the same folder is the same project: a path the route doesn't spell is no way out.
        NodeFS.symlinkSync(w.projects, NodePath.join(w.root, "alias"));
        for (const cwd of [
          w.project,
          NodePath.join(w.project, "src"),
          NodePath.join(w.projects, ".worktrees", "web", "bots", "run1"),
          NodePath.join(w.root, "alias", "web", "src"),
        ]) {
          // The client, under the scope the server gives every agent, never the agent itself.
          assert.deepStrictEqual(yield* routed.wrap(launch(cwd)), toClient);
        }
        // Its executable overridden in its settings, it is still Invincible-Agent, and still routed.
        assert.deepStrictEqual(
          yield* routed.wrap(launch(w.project, { command: "/usr/local/bin/my-ia", args: ["acp"] })),
          toClient,
        );
        // Its sessions open: the launch decides.
        assert.isNull(
          yield* admitOf(routed, { threadId: "t", cwd: w.project, driver: "acpRegistry" }),
        );
        // A route that names MCP servers gives its sessions those.
        w.writeRoutes([{ project: w.project, argv: ["invincible-agent", "acp"], mcp: ["local"] }]);
        assert.deepStrictEqual((yield* routed.wrap(launch(w.project))).mcpServers, ["local"]);
      }),
  );

  onPosix("in a routed project nothing else agent-like runs on the host", () =>
    Effect.gen(function* () {
      const w = world();
      const routed = vmRouted(host, { routeFile: w.routeFile, owner: ME, top: w.root });
      // Another ACP agent, or one that doesn't say whose it is: refused, never the host's.
      for (const one of [
        launch(w.project, { command: "gemini", args: ["--experimental-acp"], agent: "gemini" }),
        launch(w.project, { command: "/usr/local/bin/my-ia", args: ["acp"], agent: null }),
      ]) {
        refusedWith(yield* routed.wrap(one), OTHER_AGENTS);
      }
      // Any other provider's session doesn't open there, however it launches its agent.
      for (const driver of ["claudeAgent", "codex", "cursor", "opencode", "pi", "muse"]) {
        assert.match(
          (yield* admitOf(routed, { threadId: "t", cwd: w.project, driver })) ?? "",
          OTHER_AGENTS,
        );
      }
    }),
  );

  onPosix(
    "a worktree of a routed repository is the project's wherever it is, and one its VM can't reach is refused",
    () =>
      Effect.gen(function* () {
        const w = world();
        const routed = vmRouted(host, { routeFile: w.routeFile, owner: ME, top: w.root });
        // As the server makes a thread's worktree: under its home, not under the projects folder.
        const feature = NodePath.join(w.root, "home", "worktrees", "web", "feature");
        NodeFS.mkdirSync(NodePath.dirname(feature), { recursive: true });
        git(w.project, "worktree", "add", "-q", "-b", "feature", feature);
        for (const cwd of [feature, NodePath.join(feature, "src")]) {
          NodeFS.mkdirSync(cwd, { recursive: true });
          refusedWith(yield* routed.wrap(launch(cwd)), /outside the folders its VM reaches/);
          assert.match(
            (yield* admitOf(routed, { threadId: "t", cwd, driver: "claudeAgent" })) ?? "",
            OTHER_AGENTS,
          );
        }
        // Its gitdir names the project's repository, whatever its commondir, which the VM can write, says.
        const admin = NodePath.join(w.project, ".git", "worktrees", "feature");
        NodeFS.writeFileSync(NodePath.join(admin, "commondir"), `${w.root}\n`);
        refusedWith(yield* routed.wrap(launch(feature)), /outside the folders its VM reaches/);
      }),
  );

  onPosix(
    "no link in or under a routed project's .git sends a worktree's agents to the host: a .git file is read as text",
    () =>
      Effect.gen(function* () {
        const w = world();
        const routed = vmRouted(host, { routeFile: w.routeFile, owner: ME, top: w.root });
        const feature = NodePath.join(w.root, "home", "worktrees", "web", "feature");
        NodeFS.mkdirSync(NodePath.dirname(feature), { recursive: true });
        git(w.project, "worktree", "add", "-q", "-b", "feature", feature);
        const claude = (cwd: string) =>
          admitOf(routed, { threadId: "t", cwd, driver: "claudeAgent" }).pipe(
            Effect.map((why) => why ?? ""),
          );
        // The VM swaps the worktree's admin folder in the project's .git for a link elsewhere: still the project's.
        const admin = NodePath.join(w.project, ".git", "worktrees", "feature");
        NodeFS.renameSync(admin, `${admin}.real`);
        NodeFS.symlinkSync("/usr", admin);
        refusedWith(yield* routed.wrap(launch(feature)), /outside the folders its VM reaches/);
        assert.match(yield* claude(feature), OTHER_AGENTS);
        NodeFS.unlinkSync(admin);
        NodeFS.renameSync(`${admin}.real`, admin);
        // Or the project's .git itself for a link: the route is refused, and every launch with it.
        const dotgit = NodePath.join(w.project, ".git");
        NodeFS.renameSync(dotgit, `${dotgit}.real`);
        NodeFS.symlinkSync("/usr", dotgit);
        refusedWith(yield* routed.wrap(launch(feature)), /\.git is a symlink/);
        assert.match(yield* claude(feature), /\.git is a symlink/);
        NodeFS.unlinkSync(dotgit);
        NodeFS.renameSync(`${dotgit}.real`, dotgit);
        // The worktree's .git file as written: `..` taken as text, so a way round into the project's .git is the
        // project's, and one out of it isn't; a .git file naming no gitdir, or a link for one, is refused.
        const written = NodePath.join(feature, ".git");
        NodeFS.writeFileSync(
          written,
          `gitdir: ${w.root}/x/../projects/web/.git/worktrees/feature\n`,
        );
        refusedWith(yield* routed.wrap(launch(feature)), /outside the folders its VM reaches/);
        NodeFS.writeFileSync(written, `gitdir: ${w.project}/.git/worktrees/../../../../usr\n`);
        assert.deepStrictEqual(
          yield* routed.wrap(launch(feature)),
          yield* host.wrap(launch(feature)),
        );
        NodeFS.writeFileSync(written, "not a gitdir line\n");
        refusedWith(yield* routed.wrap(launch(feature)), /names no gitdir/);
        NodeFS.unlinkSync(written);
        NodeFS.symlinkSync(admin, written);
        refusedWith(yield* routed.wrap(launch(feature)), /\.git is a symlink/);
      }),
  );

  onPosix(
    "a worktree whose gitdir is in a routed project's folders but outside its .git is refused: git writes one from a .git the VM rearranged",
    () =>
      Effect.gen(function* () {
        const pointing =
          /names a gitdir, .*, in .*\/web's folders but outside its \.git, which its VM could have made/;
        // The review's two: the VM gives its project's folder a HEAD, and objects and refs leading into .git, so it
        // passes for a git directory, then links .git/worktrees into it, or points .git's commondir at it. The host's
        // git, making a thread's worktree, writes it a gitdir in the project with no .git in its path.
        for (const [how, written] of [
          // Newer git (2.49 here) writes the link's target; 2.47 and older, the path through the link.
          ["link", /\/web\/(?:x|\.git\/worktrees)\/feature\n$/],
          ["commondir", /\/web\/worktrees\/feature\n$/],
        ] as const) {
          const w = world();
          const routed = vmRouted(host, { routeFile: w.routeFile, owner: ME, top: w.root });
          const placed = (cwd: string) =>
            Effect.gen(function* () {
              refusedWith(yield* routed.wrap(launch(cwd)), pointing);
              assert.match(
                (yield* admitOf(routed, { threadId: "t", cwd, driver: "claudeAgent" })) ?? "",
                pointing,
              );
              refusedWith(
                yield* routed.wrap(
                  launch(cwd, { name: "terminal", command: "/bin/zsh", args: ["-l"], agent: null }),
                ),
                pointing,
              );
            });
          NodeFS.writeFileSync(NodePath.join(w.project, "HEAD"), "ref: refs/heads/main\n");
          NodeFS.symlinkSync(".git/objects", NodePath.join(w.project, "objects"));
          NodeFS.symlinkSync(".git/refs", NodePath.join(w.project, "refs"));
          if (how === "link") {
            NodeFS.mkdirSync(NodePath.join(w.project, "x"));
            NodeFS.symlinkSync("../x", NodePath.join(w.project, ".git", "worktrees"));
          } else {
            NodeFS.writeFileSync(NodePath.join(w.project, ".git", "commondir"), "..\n");
          }
          const feature = NodePath.join(w.root, "home", "worktrees", "web", "feature");
          NodeFS.mkdirSync(NodePath.dirname(feature), { recursive: true });
          git(w.project, "worktree", "add", "-q", "-b", "feature", feature);
          const dotgit = NodePath.join(feature, ".git");
          assert.match(NodeFS.readFileSync(dotgit, "utf8"), written);
          // Invincible-Agent, another provider's session, a terminal: none of them on the host.
          yield* placed(feature);
          if (how !== "link") continue;
          // Or a gitdir like it given as text: in its worktrees folder, or named through a link above the project, as
          // the zone's own home may be.
          NodeFS.symlinkSync(w.projects, NodePath.join(w.root, "linked"));
          for (const gitdir of [
            NodePath.join(w.projects, ".worktrees", "web", "x", "worktrees", "feature"),
            NodePath.join(w.root, "linked", "web", "x", "feature"),
          ]) {
            NodeFS.writeFileSync(dotgit, `gitdir: ${gitdir}\n`);
            yield* placed(feature);
          }
        }
      }),
  );

  onPosix(
    "a .git that's neither a file nor a folder, a FIFO say, is refused and never read: no read blocks the server",
    () =>
      Effect.gen(function* () {
        const w = world();
        const routed = vmRouted(host, { routeFile: w.routeFile, owner: ME, top: w.root });
        const folder = NodePath.join(w.root, "home", "worktrees", "web", "fifo");
        NodeFS.mkdirSync(folder, { recursive: true });
        NodeChildProcess.execFileSync("mkfifo", [NodePath.join(folder, ".git")]);
        const why = /\/fifo\/\.git is neither a file nor a folder/;
        refusedWith(yield* routed.wrap(launch(folder)), why);
        assert.match(
          (yield* admitOf(routed, { threadId: "t", cwd: folder, driver: "codex" })) ?? "",
          why,
        );
      }),
  );

  onPosix(
    "a terminal in a routed project is refused, unless its route keeps terminals on the host, which it says",
    () =>
      Effect.gen(function* () {
        const w = world();
        const routed = vmRouted(host, { routeFile: w.routeFile, owner: ME, top: w.root });
        const terminal = launch(w.project, {
          name: "terminal",
          command: "/bin/zsh",
          args: ["-l"],
          agent: null,
        });
        refusedWith(yield* routed.wrap(terminal), /terminals/);
        w.writeRoutes([
          { project: w.project, argv: ["invincible-agent", "acp"], terminals: "refuse" },
        ]);
        refusedWith(yield* routed.wrap(terminal), /terminals/);
        w.writeRoutes([
          { project: w.project, argv: ["invincible-agent", "acp"], terminals: "host" },
        ]);
        const kept = yield* routed.wrap(terminal);
        // On the host, under the scope it would have had, saying so before the shell starts.
        assert.equal(kept.command, "host:/bin/sh");
        assert.deepStrictEqual(kept.args.slice(-2), ["/bin/zsh", "-l"]);
        const said = NodeChildProcess.spawnSync(
          "/bin/sh",
          [...kept.args.slice(0, -2), "/bin/echo", "the shell"],
          { encoding: "utf8" },
        );
        assert.match(said.stdout, /runs on the host, not in the project's microVM/);
        assert.match(said.stdout, /the shell\n$/);
      }),
  );

  onPosix("a refused route never falls back to the host", () =>
    Effect.gen(function* () {
      const w = world();
      // The route file must be root's (here, the test's user stands in for root) and written by it alone.
      refusedWith(
        yield* vmRouted(host, { routeFile: w.routeFile, owner: ME + 1, top: w.root }).wrap(
          launch(w.project),
        ),
        /isn't root's/,
      );
      for (const mode of [0o664, 0o646, 0o666]) {
        NodeFS.chmodSync(w.routeFile, mode);
        refusedWith(
          yield* vmRouted(host, { routeFile: w.routeFile, owner: ME, top: w.root }).wrap(
            launch(w.project),
          ),
          /others can write it/,
        );
      }
      NodeFS.chmodSync(w.routeFile, 0o644);
      // So must the client it names.
      NodeFS.chmodSync(w.client, 0o664);
      refusedWith(
        yield* vmRouted(host, { routeFile: w.routeFile, owner: ME, top: w.root }).wrap(
          launch(w.project),
        ),
        /others can write it/,
      );
      NodeFS.chmodSync(w.client, 0o644);
      // Every folder above them too, to the top (the test's own tree): one others can write lets them swap the file.
      const deep = NodePath.join(w.root, "a", "b");
      NodeFS.mkdirSync(deep, { recursive: true, mode: 0o755 });
      const nested = NodePath.join(deep, "vm-route.json");
      NodeFS.copyFileSync(w.routeFile, nested);
      NodeFS.chmodSync(NodePath.join(w.root, "a"), 0o777);
      refusedWith(
        yield* vmRouted(host, { routeFile: nested, owner: ME, top: w.root }).wrap(
          launch(w.project),
        ),
        /folder .* others can write it/,
      );
      NodeFS.chmodSync(NodePath.join(w.root, "a"), 0o755);
      assert.deepStrictEqual(
        (yield* vmRouted(host, { routeFile: nested, owner: ME, top: w.root }).wrap(
          launch(w.project),
        )).command,
        "host:/usr/bin/python3",
      );
      // A route file named and not there refuses every launch and session: routes [] is the way to none.
      const gone = vmRouted(host, {
        routeFile: NodePath.join(w.root, "none.json"),
        owner: ME,
        top: w.root,
      });
      refusedWith(yield* gone.wrap(launch(w.project)), /isn't there/);
      refusedWith(yield* gone.wrap(launch(NodePath.join(w.projects, "other"))), /isn't there/);
      assert.match(
        (yield* admitOf(gone, {
          threadId: "t",
          cwd: NodePath.join(w.projects, "other"),
          driver: "codex",
        })) ?? "",
        /isn't there/,
      );
      // A link is refused, whoever owns what it points at.
      const linked = NodePath.join(w.root, "linked.json");
      NodeFS.symlinkSync(w.routeFile, linked);
      refusedWith(
        yield* vmRouted(host, { routeFile: linked, owner: ME, top: w.root }).wrap(
          launch(w.project),
        ),
        /isn't a regular file/,
      );
      // A route file that can't be read as routes: no launch of Invincible-Agent's is taken to be the host's.
      NodeFS.writeFileSync(w.routeFile, "{ not json");
      refusedWith(
        yield* vmRouted(host, { routeFile: w.routeFile, owner: ME, top: w.root }).wrap(
          launch(w.project),
        ),
        /can't be read/,
      );
      w.writeRoutes([{ project: "relative/web", argv: ["x"] }]);
      refusedWith(
        yield* vmRouted(host, { routeFile: w.routeFile, owner: ME, top: w.root }).wrap(
          launch(w.project),
        ),
        /can't be read/,
      );
      // With routes, a launch whose folder isn't known can't be shown to be outside them.
      w.writeRoutes([{ project: w.project, argv: ["invincible-agent", "acp"] }]);
      refusedWith(
        yield* vmRouted(host, { routeFile: w.routeFile, owner: ME, top: w.root }).wrap(
          launch(undefined),
        ),
        /no working folder/,
      );
    }),
  );

  onPosix(
    "a launch's folder is matched as it really is, by whole names: no `..`, prefix or link changes its project",
    () =>
      Effect.gen(function* () {
        const w = world();
        const routed = vmRouted(host, { routeFile: w.routeFile, owner: ME, top: w.root });
        const toClient = {
          command: "host:/usr/bin/python3",
          args: ["-I", w.client, w.routeFile, w.project],
          // Its session gets no MCP server but those its route names: none here.
          mcpServers: [],
        };
        // A folder whose name only starts with the project's is another project.
        const webapp = NodePath.join(w.projects, "webapp");
        NodeFS.mkdirSync(webapp);
        assert.deepStrictEqual(
          yield* routed.wrap(launch(webapp)),
          yield* host.wrap(launch(webapp)),
        );
        // A `..` the kernel takes from where a link before it leads, not from its text: refused, out of the project or in.
        for (const climbing of [`${w.project}/../other`, `${w.projects}/other/../web/src`]) {
          refusedWith(yield* routed.wrap(launch(climbing)), /has a \.\. in it/);
          assert.match(
            (yield* admitOf(routed, { threadId: "t", cwd: climbing, driver: "codex" })) ?? "",
            /has a \.\. in it/,
          );
        }
        // A link in a routed project's folders is one its VM could have made: refused, wherever it leads.
        const leading = NodePath.join(w.project, "elsewhere");
        NodeFS.symlinkSync(NodePath.join(w.projects, "other"), leading);
        // Or a worktree folder it reaches swapped for a link to a folder of the host's.
        const run1 = NodePath.join(w.projects, ".worktrees", "web", "bots", "run1");
        NodeFS.rmSync(run1, { recursive: true });
        NodeFS.mkdirSync(NodePath.join(w.root, "host-folder"));
        NodeFS.symlinkSync(NodePath.join(w.root, "host-folder"), run1);
        // Or a link of the host's own whose text goes through one of them.
        const shortcut = NodePath.join(w.root, "shortcut");
        NodeFS.symlinkSync(leading, shortcut);
        for (const linked of [leading, run1, shortcut]) {
          refusedWith(yield* routed.wrap(launch(linked)), /has a link in it/);
          assert.match(
            (yield* admitOf(routed, { threadId: "t", cwd: linked, driver: "codex" })) ?? "",
            /has a link in it/,
          );
        }
        // A link into the project from outside it is where it leads.
        NodeFS.symlinkSync(w.project, NodePath.join(w.root, "into"));
        assert.deepStrictEqual(yield* routed.wrap(launch(NodePath.join(w.root, "into"))), toClient);
        // A folder that can't be resolved can't be shown to be outside every route.
        refusedWith(
          yield* routed.wrap(launch(NodePath.join(w.root, "nowhere"))),
          /can't be resolved/,
        );
        assert.match(
          (yield* admitOf(routed, {
            threadId: "t",
            cwd: NodePath.join(w.root, "nowhere"),
            driver: "codex",
          })) ?? "",
          /can't be resolved/,
        );
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || !CASE_FOLDS)(
    "a launch in a routed project named in another case is the project's, and a link the VM made in it is refused",
    () =>
      Effect.gen(function* () {
        const w = world();
        const routed = vmRouted(host, { routeFile: w.routeFile, owner: ME, top: w.root });
        assert.deepStrictEqual(
          yield* routed.wrap(launch(NodePath.join(w.projects, "WEB", "src"))),
          {
            command: "host:/usr/bin/python3",
            args: ["-I", w.client, w.routeFile, w.project],
            mcpServers: [],
          },
        );
        NodeFS.symlinkSync(
          NodePath.join(w.projects, "other"),
          NodePath.join(w.project, "elsewhere"),
        );
        const linked = NodePath.join(w.projects, "WEB", "elsewhere");
        refusedWith(yield* routed.wrap(launch(linked)), /has a link in it/);
        assert.match(
          (yield* admitOf(routed, { threadId: "t", cwd: linked, driver: "codex" })) ?? "",
          /has a link in it/,
        );
      }),
  );

  onPosix(
    "a route file holds its shape and one route for a project, each by its real path; anything else refuses every launch",
    () =>
      Effect.gen(function* () {
        const w = world();
        const routed = vmRouted(host, { routeFile: w.routeFile, owner: ME, top: w.root });
        const other = NodePath.join(w.projects, "other");
        const entry = (project: string, more: Record<string, unknown> = {}) => ({
          project,
          argv: ["invincible-agent", "acp"],
          env: {},
          pass: [],
          ...more,
        });
        // The same project twice, or one inside another's folders: which route a launch takes is never a guess.
        for (const routes of [
          [entry(w.project), entry(w.project)],
          [entry(w.project), entry(NodePath.join(w.project, "src"))],
          [entry(w.project), entry(NodePath.join(w.projects, ".worktrees", "web", "bots"))],
        ]) {
          w.writeRoutes(routes);
          refusedWith(yield* routed.wrap(launch(other)), /overlap/);
        }
        // A project named by another path than its own, or one that isn't there, or isn't a repository.
        // (A link to the project alone: its worktrees, beside the link, aren't there to be checked.)
        NodeFS.symlinkSync(w.project, NodePath.join(w.root, "web"));
        w.writeRoutes([entry(NodePath.join(w.root, "web"))]);
        refusedWith(yield* routed.wrap(launch(other)), /route for .* isn't its real path/);
        w.writeRoutes([entry(NodePath.join(w.projects, "gone"))]);
        refusedWith(yield* routed.wrap(launch(other)), /can't be resolved/);
        w.writeRoutes([entry(other)]);
        refusedWith(yield* routed.wrap(launch(other)), /isn't a git repository/);
        // A project whose .git isn't a folder of its own, as a second route's for one repository would be: a link to
        // another's, or a file naming one of its worktrees.
        NodeFS.symlinkSync(NodePath.join(w.project, ".git"), NodePath.join(other, ".git"));
        w.writeRoutes([entry(w.project), entry(other)]);
        refusedWith(yield* routed.wrap(launch(other)), /route for .*other: its \.git is a symlink/);
        NodeFS.unlinkSync(NodePath.join(other, ".git"));
        NodeFS.writeFileSync(
          NodePath.join(other, ".git"),
          `gitdir: ${NodePath.join(w.project, ".git", "worktrees", "other")}\n`,
        );
        refusedWith(
          yield* routed.wrap(launch(other)),
          /route for .*other: its \.git isn't a folder/,
        );
        NodeFS.unlinkSync(NodePath.join(other, ".git"));
        // Its worktrees, where they are, by their real path too.
        const worktrees = NodePath.join(w.projects, ".worktrees", "web");
        NodeFS.renameSync(worktrees, `${worktrees}.real`);
        NodeFS.symlinkSync(`${worktrees}.real`, worktrees);
        w.writeRoutes([entry(w.project)]);
        refusedWith(yield* routed.wrap(launch(other)), /isn't its real path/);
        NodeFS.unlinkSync(worktrees);
        NodeFS.renameSync(`${worktrees}.real`, worktrees);
        // An entry of another shape: no command, a variable that can't be one, a pass that isn't a list, terminals
        // that aren't "host" or "refuse", no socket.
        for (const wrong of [
          [entry(w.project, { argv: [] })],
          [entry(w.project, { env: { "NOT A NAME": "x" } })],
          [entry(w.project, { pass: "GH_TOKEN" })],
          [entry(w.project, { terminals: "vm" })],
        ]) {
          w.writeRoutes(wrong);
          refusedWith(yield* routed.wrap(launch(other)), /can't be read as routes/);
        }
        NodeFS.writeFileSync(
          w.routeFile,
          JSON.stringify({ client: w.client, routes: [entry(w.project)] }),
        );
        refusedWith(yield* routed.wrap(launch(other)), /can't be read as routes/);
        // The route file and the client by their real paths only: a link on the way could be swapped by whoever can
        // write the folder it's in, for another root's file that routes nothing.
        w.writeRoutes([entry(w.project)]);
        const linked = NodePath.join(w.root, "linked");
        NodeFS.symlinkSync(w.root, linked);
        const throughLink = vmRouted(host, {
          routeFile: NodePath.join(linked, "vm-route.json"),
          owner: ME,
          top: w.root,
        });
        refusedWith(
          yield* throughLink.wrap(launch(other)),
          /the route file .*\/linked\/vm-route\.json isn't named by its real path/,
        );
        w.writeRoutes([entry(w.project)], { client: NodePath.join(linked, "client.py") });
        refusedWith(
          yield* routed.wrap(launch(other)),
          /the client .*\/linked\/client\.py isn't named by its real path/,
        );
        // As it should be, the same file routes again.
        w.writeRoutes([entry(w.project)]);
        assert.deepStrictEqual(yield* routed.wrap(launch(other)), yield* host.wrap(launch(other)));
      }),
  );

  onPosix(
    "the server's scope is the routed one, over the scope it wraps, as the zone's unit names the file",
    () =>
      Effect.gen(function* () {
        const w = world();
        const scope = (env: NodeJS.ProcessEnv) =>
          Effect.service(AgentScope).pipe(
            Effect.provide(routing(Layer.succeed(AgentScope, host), ME, w.root)),
            Effect.provideService(HostProcess.Environment, env),
          );
        const named = yield* scope({ INVAPP_VM_ROUTE: ` ${w.routeFile} ` });
        assert.deepStrictEqual(yield* named.wrap(launch(w.project)), {
          command: "host:/usr/bin/python3",
          args: ["-I", w.client, w.routeFile, w.project],
          // Its session gets no MCP server but those its route names: none here.
          mcpServers: [],
        });
        assert.match(
          (yield* admitOf(named, { threadId: "t", cwd: w.project, driver: "codex" })) ?? "",
          OTHER_AGENTS,
        );
        for (const env of [{}, { INVAPP_VM_ROUTE: "  " }, { T3CODE_VM_ROUTE: w.routeFile }]) {
          const off = yield* scope(env);
          assert.deepStrictEqual(
            yield* off.wrap(launch(w.project)),
            yield* host.wrap(launch(w.project)),
          );
        }
      }),
  );

  // The ACP runtime asks the scope for each launch but one it contains itself (`ownDescendantProcessGroups`, on Linux), or
  // one through a shell (Windows'), which would run a routed agent on the host with no refusal: nothing the server runs
  // may set it.
  it("every agent launch reaches the scope: no code outside tests sets ownDescendantProcessGroups", () => {
    const setting = [
      "apps/server/src",
      ...NodeFS.readdirSync(NodePath.join(REPO, "packages")).map((name) => `packages/${name}/src`),
    ]
      .filter((folder) => NodeFS.existsSync(NodePath.join(REPO, folder)))
      .flatMap((folder) =>
        NodeFS.readdirSync(NodePath.join(REPO, folder), { recursive: true, encoding: "utf8" })
          .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$|(^|\/)testkit\//.test(file))
          .map((file) => `${folder}/${file}`),
      )
      .filter((file) =>
        NodeFS.readFileSync(NodePath.join(REPO, file), "utf8").includes(
          "ownDescendantProcessGroups",
        ),
      );
    assert.deepStrictEqual(setting, ["packages/provider-acp/src/server/AcpSessionRuntime.ts"]);
  });

  // The one provider whose sessions open in a routed project is the ACP registry's, Invincible-Agent's: vmScope.ts names
  // its driver as the registry's adapter does, which doesn't export it.
  it("the registry's driver is the one vmScope.ts lets open a session in a routed project", () => {
    const adapter = NodeFS.readFileSync(
      NodePath.join(REPO, "packages/provider-acp-registry/src/server/adapter.ts"),
      "utf8",
    );
    assert.include(
      adapter,
      'export const ACP_REGISTRY_PROVIDER = ProviderDriverKind.make("acpRegistry");',
    );
  });
});

/** The server's text generation (TextGeneration.make), over one ready provider that notes each call it gets. */
const textGeneration = (ran: Array<string>) => {
  const instanceId = ProviderInstanceId.make("claude");
  const driver = ProviderDriverKind.make("claudeAgent");
  const snapshot: ServerProvider = {
    instanceId,
    driver,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    version: null,
    checkedAt: "1970-01-01T00:00:00Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  const noted = <A>(operation: string, result: A) =>
    Effect.sync(() => (ran.push(operation), result));
  const instance: ProviderInstance = {
    instanceId,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: instanceId },
    displayName: undefined,
    enabled: true,
    snapshot: { getSnapshot: Effect.succeed(snapshot) } as ProviderInstance["snapshot"],
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration: TextGeneration.TextGeneration.of({
      generateCommitMessage: () => noted("generateCommitMessage", { subject: "s", body: "" }),
      generatePrContent: () => noted("generatePrContent", { title: "t", body: "" }),
      generateBranchName: () => noted("generateBranchName", { branch: "b" }),
      generateThreadTitle: () => noted("generateThreadTitle", { title: "t" }),
      generateReviewGuide: () => Effect.die("not asked for here"),
      generateTranscriptionPostProcessing: () =>
        noted("generateTranscriptionPostProcessing", { transcription: "x" }),
    }),
  };
  const model: ModelSelection = { instanceId, model: "m" };
  return TextGeneration.make.pipe(
    Effect.map((service) => ({ service, model })),
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          listInstances: Effect.succeed([instance]),
          getInstance: (id) => Effect.succeed(id === instanceId ? instance : undefined),
        }),
        ServerSettings.layerTest(),
        Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => Effect.die("not asked for here"),
        }),
        ProviderInstallationGate.layer,
      ),
    ),
  );
};

describe("text generation in a routed project", () => {
  onPosix(
    "is refused, every kind, before any provider runs: it would run on the host with the project's settings",
    () => {
      const w = world();
      return Effect.gen(function* () {
        const other = NodePath.join(w.projects, "other");
        const scratch = NodeFS.mkdtempSync(NodePath.join(w.root, "review-"));
        // A thread's worktree, under the server's home: the project's by its repository.
        const thread = NodePath.join(w.root, "home", "worktrees", "web", "t1");
        git(w.project, "worktree", "add", "-q", "-b", "t1", thread);
        const ran: Array<string> = [];
        const { service, model } = yield* textGeneration(ran);
        const each = (
          cwd: string,
        ): Record<string, Effect.Effect<unknown, TextGenerationError>> => ({
          commit: service.generateCommitMessage({
            cwd,
            branch: null,
            stagedSummary: "",
            stagedPatch: "",
            modelSelection: model,
          }),
          pr: service.generatePrContent({
            cwd,
            baseBranch: "main",
            headBranch: "t1",
            commitSummary: "",
            diffSummary: "",
            diffPatch: "",
            modelSelection: model,
          }),
          branch: service.generateBranchName({ cwd, message: "m", modelSelection: model }),
          title: service.generateThreadTitle({
            cwd,
            message: "m",
            linkedContext: "",
            modelSelection: model,
          }),
          // Its checkout is a scratch folder; the project it was made from is what's routed.
          guide: service.generateReviewGuide({
            cwd: scratch,
            projectCwd: cwd,
            number: 1,
            title: "",
            description: "",
            baseBranch: "main",
            baseCommit: "",
            settledReview: "",
            modelSelection: model,
          }),
          transcription: service.generateTranscriptionPostProcessing({
            cwd,
            prompt: "p",
            modelSelection: model,
          }),
        });

        for (const [where, cwd] of [
          ["project", w.project],
          ["thread's worktree", thread],
        ] as const) {
          for (const [kind, generate] of Object.entries(each(cwd))) {
            const exit = yield* Effect.exit(generate);
            assert.equal(exit._tag, "Failure", `${kind} in the ${where} wasn't refused`);
            assert.match(
              JSON.stringify(exit),
              /invz-vm: commit and PR text generation is off for projects that run agents in a microVM: .*whose agents run in its microVM/,
            );
          }
        }
        assert.deepStrictEqual(ran, []);

        // Elsewhere in the zone, as before.
        const { guide: _, ...elsewhere } = each(other);
        for (const generate of Object.values(elsewhere)) yield* generate;
        assert.deepStrictEqual(ran.toSorted(), [
          "generateBranchName",
          "generateCommitMessage",
          "generatePrContent",
          "generateThreadTitle",
          "generateTranscriptionPostProcessing",
        ]);
      }).pipe(
        Effect.provideService(HostProcess.Environment, {
          ...process.env,
          INVAPP_VM_ROUTE: w.routeFile,
        }),
        Effect.provideService(RouteOwner, ME),
        Effect.provideService(RouteTop, w.root),
      );
    },
  );
});

/** A thread's runtime policy as the server resolves it (layerFromProjectStore), in `root` with the given folders. */
const policyFor = (
  root: string,
  workspace:
    | {
        readonly folders: ReadonlyArray<string>;
        readonly extraRoots: ReadonlyArray<string>;
      }
    | "unreadable",
) => {
  const projectId = ProjectId.make("project:vm-scope");
  const threadId = ThreadId.make("thread:vm-scope");
  const instanceId = ProviderInstanceId.make("codex");
  const modelSelection: ModelSelection = { instanceId, model: "m" };
  const threadAt = (now: DateTime.Utc): OrchestrationV2AppThread => ({
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Folders",
    providerInstanceId: instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  });
  return Effect.gen(function* () {
    const policies = yield* RuntimePolicy.RuntimePolicyV2;
    return yield* policies.resolve({ thread: threadAt(yield* DateTime.now), modelSelection });
  }).pipe(
    Effect.provide(
      RuntimePolicy.layerFromProjectStore.pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(WorkspaceFolders.WorkspaceFolders)({
            forThread: () =>
              workspace === "unreadable"
                ? Effect.fail(
                    new WorkspaceFoldersError({
                      operation: "list",
                      detail: "the thread's folders can't be read",
                    }),
                  )
                : Effect.succeed({
                    folders: workspace.folders.map((path) => ({
                      name: NodePath.basename(path),
                      path,
                      isGitRepository: true,
                    })),
                    extraRoots: workspace.extraRoots,
                  }),
          }),
        ),
        Layer.provide(
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getInstance: () => Effect.undefined,
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: () =>
              Effect.succeedSome({
                projectId,
                title: "Project",
                workspaceRoot: root,
                defaultModelSelection: null,
                defaultThreadEnvMode: null,
                hasCustomTitle: false,
                autoPull: false,
                faviconPath: null,
                projectIcon: null,
                scripts: [],
                trackedFolders: [],
                pinnedAt: null,
                archivedAt: null,
                createdAt: "2026-12-10T00:00:00.000Z",
                updatedAt: "2026-12-10T00:00:00.000Z",
                deletedAt: null,
              }),
          }),
        ),
      ),
    ),
  );
};

describe("a thread with several folders", () => {
  onPosix(
    "is refused where some are a routed project's and some aren't, on either side of its microVM",
    () => {
      const w = world();
      const other = NodePath.join(w.projects, "other");
      const elsewhere = NodePath.join(w.root, "elsewhere");
      NodeFS.mkdirSync(elsewhere);
      const refusedFor = (exit: { readonly _tag: string }) => {
        assert.equal(exit._tag, "Failure", "not refused");
        assert.match(
          JSON.stringify(exit),
          /invz-vm: .* is .*web's, whose agents run in its microVM, and .*, another of this thread's folders, isn't within its VM's reach/,
        );
      };
      return Effect.gen(function* () {
        // A host agent's thread given the routed project as another folder, and the project's agent given one outside.
        refusedFor(
          yield* Effect.exit(policyFor(other, { folders: [w.project], extraRoots: [w.project] })),
        );
        refusedFor(
          yield* Effect.exit(policyFor(w.project, { folders: [other], extraRoots: [other] })),
        );
        // The project's own folders, and folders that are no routed project's, are a thread's as before.
        const inside = yield* policyFor(w.project, {
          folders: [NodePath.join(w.project, "src")],
          extraRoots: [],
        });
        assert.equal(inside.cwd, w.project);
        const apart = yield* policyFor(other, { folders: [elsewhere], extraRoots: [elsewhere] });
        assert.deepStrictEqual(apart.workspace?.extraRoots, [elsewhere]);
      }).pipe(
        Effect.provideService(HostProcess.Environment, {
          ...process.env,
          INVAPP_VM_ROUTE: w.routeFile,
        }),
        Effect.provideService(RouteOwner, ME),
        Effect.provideService(RouteTop, w.root),
      );
    },
  );

  onPosix(
    "where its folders can't be read, its turn runs in its own folder alone, placed as that folder is",
    () => {
      const w = world();
      const other = NodePath.join(w.projects, "other");
      return Effect.gen(function* () {
        // Upstream's fallback, in a zone with a route: not refused, and handed no folder but its own, on either side.
        for (const cwd of [w.project, other]) {
          const policy = yield* policyFor(cwd, "unreadable");
          assert.equal(policy.cwd, cwd);
          assert.isUndefined(policy.workspace);
        }
      }).pipe(
        Effect.provideService(HostProcess.Environment, {
          ...process.env,
          INVAPP_VM_ROUTE: w.routeFile,
        }),
        Effect.provideService(RouteOwner, ME),
        Effect.provideService(RouteTop, w.root),
      );
    },
  );
});
