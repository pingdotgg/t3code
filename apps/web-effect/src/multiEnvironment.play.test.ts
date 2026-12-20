import { EnvironmentId, ProviderInstanceId, ThreadId, ProjectId } from "@t3tools/contracts";
import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";

import { projectKey } from "@t3tools/client-runtime/state/entities";

import { AppNoDeps } from "./components/App.ts";
import { AppMessage } from "./components/app/appSchema.ts";
import * as ComposerApi from "./services/ComposerApi.ts";
import type { ShellState } from "./model.ts";
import { AppRoute, threadRoute } from "./routes.ts";
import * as SettingsCoreApi from "./services/SettingsCoreApi.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";

// One repository, cloned on this machine and on the build box.
const repository = {
  canonicalKey: "github.com/pingdotgg/t3code",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "git@github.com:pingdotgg/t3code.git",
  },
  displayName: "t3code",
};

const shellOn = (
  environmentId: EnvironmentId,
  project: string,
  title: string,
  threadTitle: string,
  hasCustomTitle?: boolean,
): ShellState => ({
  projects: [
    {
      id: ProjectId.make(project),
      environmentId,
      title,
      ...(hasCustomTitle === undefined ? {} : { hasCustomTitle }),
      repositoryIdentity: repository,
      workspaceRoot: `/workspace/${title}`,
      defaultProvider: ProviderInstanceId.make("devReplay"),
      defaultModel: "showcase",
    },
  ],
  threads: [
    {
      id: ThreadId.make(`${project}-thread`),
      environmentId,
      projectId: ProjectId.make(project),
      title: threadTitle,
      status: "idle",
      provider: ProviderInstanceId.make("devReplay"),
      model: "showcase",
      interactionMode: "default",
      runtimeMode: "full-access",
      branch: "main",
      updatedAt: "2026-11-25T21:00:00.000Z",
      latestMessagePreview: null,
      hasPendingApproval: false,
      lastError: null,
    },
  ],
});

it.effect("groups one repository across machines and filters pull requests by server", () => {
  return Effect.gen(function* () {
    const settings = yield* SettingsCoreApi.SettingsCoreApi;
    yield* settings.updateClientSettings({ boringSidebarEnabled: true });
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    // Both machines' clones are one project folder, holding both threads.
    yield* play.expect(Locator.text("Local thread")).toExist();
    yield* play.expect(Locator.text("Build box thread")).toExist();
    const folder = HtmlLocator.role("button", { name: "t3code (2)" });
    yield* play.expect(folder).toExist();

    // Pull requests merge both servers (rows named by theirs); the Server filter narrows to one.
    yield* router.push(AppRoute.PullRequests());
    yield* play
      .expect(Locator.text("feat(web-effect): port T3 Code web app to @effect/ui"))
      .toExist();
    const pullRequest = HtmlLocator.role("button", {
      name: "#142 feat(web-effect): port T3 Code web app to @effect/ui",
    });
    // Reachable from both, it is listed once, as the primary's.
    yield* play.expect(Locator.inside(pullRequest, Locator.text("Local"))).toExist();
    yield* play.click(HtmlLocator.role("button", { name: /Filters/ }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Server" }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: "Build box" }));
    yield* play.expect(Locator.inside(pullRequest, Locator.text("Build box"))).toExist();
    yield* play.expect(Locator.inside(pullRequest, Locator.text("Local"))).toBeAbsent();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTest({
        url: "/",
        environments: [
          LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
          {
            environmentId: EnvironmentId.make("remote-env"),
            label: "Build box",
            primary: false,
            phase: "connected",
            error: null,
            address: "https://build-box.example",
          },
        ],
        seeds: {
          "remote-env": {
            shell: shellOn(
              EnvironmentId.make("remote-env"),
              "proj-box",
              "t3code-box",
              "Build box thread",
            ),
          },
        },
        server: { shell: shellOn(memoryEnvironmentId, "proj-local", "t3code", "Local thread") },
      }),
    ),
  );
});

// Another repository, only on the build box, so it is a project of its own.
const buildBoxShell = shellOn(
  EnvironmentId.make("remote-env"),
  "proj-box",
  "api",
  "Build box thread",
);
const apiOnBuildBox: ShellState = {
  ...buildBoxShell,
  projects: buildBoxShell.projects.map((project) => ({ ...project, repositoryIdentity: null })),
};

it.effect(
  "hides and restores a machine's threads and drafts from the project picker, as apps/web",
  () =>
    Effect.gen(function* () {
      const composer = yield* ComposerApi.ComposerApi;
      yield* composer.saveDraft(
        `new:${projectKey({ environmentId: EnvironmentId.make("remote-env"), projectId: ProjectId.make("proj-box") })}`,
        { text: "Unsent on the build box", attachments: [], previews: {}, imageBytes: {} },
      );
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const draft = Locator.text("Unsent on the build box");
      const remoteThread = Locator.text("Build box thread");
      yield* play.expect(draft).toExist();
      yield* play.expect(remoteThread).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Projects" }));
      yield* play.click(HtmlLocator.role("button", { name: "All environments" }));
      yield* play.click(HtmlLocator.role("checkbox", { name: "Build box" }));
      yield* play.expect(Locator.text("Local thread")).toExist();
      yield* play.expect(remoteThread).toBeAbsent();
      yield* play.expect(draft).toBeAbsent();
      // The trigger names the machines left while it hides one.
      yield* play.expect(HtmlLocator.role("button", { name: "Projects · Local" })).toExist();

      // With one project left in view, New starts there instead of asking which project.
      yield* play.keydown(HtmlLocator.label("Search projects"), "Escape");
      yield* play.click(HtmlLocator.role("button", { name: "New thread" }));
      assert.match((yield* Router.Router).location().url, /^\/draft\//);

      yield* play.click(HtmlLocator.role("button", { name: "Projects · Local" }));
      yield* play.click(HtmlLocator.role("checkbox", { name: "All environments" }));
      yield* play.expect(remoteThread).toExist();
      yield* play.expect(draft).toExist();
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTest({
          url: "/",
          environments: [
            LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
            {
              environmentId: EnvironmentId.make("remote-env"),
              label: "Build box",
              primary: false,
              phase: "connected",
              error: null,
              address: "https://build-box.example",
            },
          ],
          seeds: { "remote-env": { shell: apiOnBuildBox } },
          server: { shell: shellOn(memoryEnvironmentId, "proj-local", "t3code", "Local thread") },
        }),
      ),
    ),
);

it.effect("a thread on a checkout added after the rename heads with the renamed name", () => {
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* router.push(
      threadRoute({
        environmentId: EnvironmentId.make("remote-env"),
        threadId: ThreadId.make("proj-box-thread"),
      }),
    );
    yield* play.expect(HtmlLocator.role("button", { name: "New thread in T3" })).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTest({
        url: "/",
        environments: [
          LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
          {
            environmentId: EnvironmentId.make("remote-env"),
            label: "Build box",
            primary: false,
            phase: "connected",
            error: null,
            address: "https://build-box.example",
          },
        ],
        seeds: {
          "remote-env": {
            shell: shellOn(
              EnvironmentId.make("remote-env"),
              "proj-box",
              "t3code-box",
              "Build box thread",
            ),
          },
        },
        server: { shell: shellOn(memoryEnvironmentId, "proj-local", "T3", "Local thread", true) },
      }),
    ),
  );
});

const twoMachines = LayersFixtures.makeTest({
  url: "/",
  environments: [
    LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
    {
      environmentId: EnvironmentId.make("remote-env"),
      label: "Build box",
      primary: false,
      phase: "connected",
      error: null,
      address: "https://build-box.example",
    },
  ],
  seeds: {
    "remote-env": {
      shell: shellOn(
        EnvironmentId.make("remote-env"),
        "proj-box",
        "t3code-box",
        "Build box thread",
      ),
    },
  },
  server: { shell: shellOn(memoryEnvironmentId, "proj-local", "t3code", "Local thread") },
});

it.effect("the sidebar offers Show all environments when the filter hides every thread", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const thread = HtmlLocator.role("button", { name: /^Local thread/ });
    yield* play.expect(thread).toExist();
    play.root.send(
      AppMessage.ChangedSidebarEnvironmentFilter({
        excluded: [memoryEnvironmentId, EnvironmentId.make("remote-env")],
      }),
    );
    yield* play.expect(Locator.text("No threads in the selected environments")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Show all environments" }));
    yield* play.expect(thread).toExist();
    yield* play.expect(Locator.text("No threads in the selected environments")).toBeAbsent();
  }).pipe(Effect.provide(twoMachines)),
);

it.effect("pinning an environment in a picker leaves the picked one as it was", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* router.push(AppRoute.Usage());
    yield* play.click(HtmlLocator.role("button", { name: /All environments/ }));
    const buildBox = HtmlLocator.role("menuitemcheckbox", { name: /Build box/ });
    yield* play.expect(buildBox).toHaveAttribute("aria-checked", "true");
    yield* play.click(HtmlLocator.role("button", { name: "Pin Build box" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Unpin Build box" })).toExist();
    yield* play.expect(buildBox).toHaveAttribute("aria-checked", "true");
    yield* play.click(HtmlLocator.role("button", { name: /All environments/ }));

    yield* router.push(AppRoute.SettingsSection({ params: { section: "labs" } }));
    const scope = HtmlLocator.role("button", { name: /^Environment scope: / });
    yield* play.click(scope);
    yield* play.click(HtmlLocator.role("button", { name: "Unpin Build box" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Pin Build box" })).toExist();
    yield* play.expect(scope).toHaveAttribute("aria-expanded", "true");
    yield* play
      .expect(HtmlLocator.role("button", { name: "Environment scope: Build box" }))
      .toBeAbsent();
    yield* play.click(scope);

    yield* router.push(AppRoute.NewThread());
    const runOn = HtmlLocator.role("button", { name: "Run on" });
    yield* play.click(runOn);
    const local = HtmlLocator.role("menuitemradio", { name: "Local" });
    yield* play.expect(local).toHaveAttribute("aria-checked", "true");
    yield* play.click(HtmlLocator.role("button", { name: "Pin Build box" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Unpin Build box" })).toExist();
    yield* play.expect(local).toHaveAttribute("aria-checked", "true");
    yield* play.expect(runOn).toHaveAttribute("aria-expanded", "true");
  }).pipe(Effect.provide(twoMachines)),
);

// The registry adds saved environments before the primary, so apps/web's Usage lists the build
// box first once both are pinned.
const twoPinnedMachines = LayersFixtures.makeTest({
  url: "/",
  environments: [
    { ...LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT, pinned: true, catalogOrder: 1 },
    {
      environmentId: EnvironmentId.make("remote-env"),
      label: "Build box",
      primary: false,
      phase: "connected",
      error: null,
      address: "https://build-box.example",
      pinned: true,
      catalogOrder: 0,
    },
  ],
  seeds: {
    "remote-env": {
      shell: shellOn(
        EnvironmentId.make("remote-env"),
        "proj-box",
        "t3code-box",
        "Build box thread",
      ),
    },
  },
  server: { shell: shellOn(memoryEnvironmentId, "proj-local", "t3code", "Local thread") },
});

it.effect("Usage lists pinned environments in the registry's order, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* router.push(AppRoute.Usage());
    yield* play.click(HtmlLocator.role("button", { name: /All environments/ }));
    const rows = HtmlLocator.role("menuitemcheckbox", { name: /^(Local|Build box)/ });
    yield* play.expect(rows).toExist();
    const firstRow = Locator.make("the first environment row", (root) =>
      Locator.all(root, rows).slice(0, 1),
    );
    yield* play.expect(firstRow).toHaveText(/Build box/);
  }).pipe(Effect.provide(twoPinnedMachines)),
);

it.effect("the settings environment scope picker shows each row's host, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* router.push(AppRoute.SettingsSection({ params: { section: "labs" } }));
    yield* play.click(HtmlLocator.role("button", { name: /^Environment scope: / }));
    const buildBox = HtmlLocator.role("menuitem", { name: /^Build box/ });
    yield* play.expect(buildBox).toHaveText(/Build box\s*build-box\.example/);
  }).pipe(Effect.provide(twoMachines)),
);

// A repository opened at its root and at a package inside it, the package listed first.
const nestedProject = (id: string, workspaceRoot: string, title: string) => ({
  ...shellOn(memoryEnvironmentId, id, title, `${title} thread`).projects[0]!,
  workspaceRoot,
  repositoryIdentity: { ...repository, rootPath: "/workspace/t3code" },
});
const rootAndPackage = LayersFixtures.makeTest({
  url: "/",
  environments: [
    LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
    {
      environmentId: EnvironmentId.make("remote-env"),
      label: "Build box",
      primary: false,
      phase: "connected",
      error: null,
      address: "https://build-box.example",
    },
  ],
  server: {
    shell: {
      ...shellOn(memoryEnvironmentId, "proj-local", "t3code", "Local thread"),
      projects: [
        nestedProject("proj-server", "/workspace/t3code/apps/server", "server"),
        nestedProject("proj-root", "/workspace/t3code", "t3code"),
      ],
    },
  },
});

it.effect("the settings project scope shows a repository by its root checkout, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* router.push(AppRoute.SettingsSection({ params: { section: "threads" } }));
    yield* play.click(HtmlLocator.role("button", { name: /^Project scope: / }));
    const row = HtmlLocator.role("menuitem", { name: /t3code/ });
    yield* play.expect(row).toHaveText(/\/workspace\/t3code$/);
  }).pipe(Effect.provide(rootAndPackage)),
);

// A saved machine that is not connected, as apps/web's settings scope still lists it.
const offlineMachine = LayersFixtures.makeTest({
  url: "/",
  environments: [
    LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
    {
      environmentId: EnvironmentId.make("remote-env"),
      label: "Build box",
      primary: false,
      phase: "offline",
      error: null,
      address: "https://build-box.example",
    },
  ],
  server: { shell: shellOn(memoryEnvironmentId, "proj-local", "t3code", "Local thread") },
});

it.effect("the settings scope offers an offline environment, whose pages ask to reconnect", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* router.push(AppRoute.SettingsSection({ params: { section: "threads" } }));
    yield* play.click(HtmlLocator.role("button", { name: /^Environment scope: / }));
    const buildBox = HtmlLocator.role("menuitem", { name: /^Build box/ });
    yield* play.expect(buildBox).toHaveText(/Build box\s*build-box\.example\s*Offline/);
    yield* play.click(buildBox);
    yield* play
      .expect(HtmlLocator.role("button", { name: "Environment scope: Build box" }))
      .toExist();
    yield* play.expect(Locator.text("Reconnect Build box to change its settings.")).toExist();

    // Scheduled tasks shows a disconnected machine itself and keeps an open editor.
    yield* router.push(AppRoute.SettingsSection({ params: { section: "scheduled-tasks" } }));
    yield* play.expect(Locator.text("Reconnect Build box to change its settings.")).toBeAbsent();

    // Device pages and Projects show whatever the scope.
    yield* router.push(
      AppRoute.SettingsSection({
        params: { section: "projects" },
        search: { machine: EnvironmentId.make("remote-env") },
      }),
    );
    yield* play.expect(Locator.text("Reconnect Build box to change its settings.")).toBeAbsent();
  }).pipe(Effect.provide(offlineMachine)),
);

// Only the build box has the Labs MCP gateway on; apps/web shows Tools for any environment.
const gatewayOnBuildBox = LayersFixtures.makeTest({
  url: "/",
  environments: [
    LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
    {
      environmentId: EnvironmentId.make("remote-env"),
      label: "Build box",
      primary: false,
      phase: "connected",
      error: null,
      address: "https://build-box.example",
    },
  ],
  serverConfigs: {
    "remote-env": ServerConfigFixtures.serverConfig({ settings: { mcpGatewayEnabled: true } }),
  },
  server: { shell: shellOn(memoryEnvironmentId, "proj-local", "t3code", "Local thread") },
});

it.effect(
  "settings shows Tools in the nav and search when any environment has the MCP gateway",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;

      yield* router.push(AppRoute.SettingsSection({ params: { section: "general" } }));
      const tools = HtmlLocator.role("button", { name: "Tools" });
      yield* play.click(tools);
      yield* play.expect(tools).toHaveAttribute("aria-current", "page");
      assert.strictEqual(router.location().url, "/settings/tools");

      yield* play.type(HtmlLocator.role("combobox", { name: "Search settings" }), "mcp servers");
      yield* play.expect(Locator.text("MCP servers")).toExist();
    }).pipe(Effect.provide(gatewayOnBuildBox)),
);

const mcpFailureOnBuildBox = LayersFixtures.makeTest({
  environments: [
    LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
    {
      environmentId: EnvironmentId.make("remote-env"),
      label: "Build box",
      primary: false,
      phase: "connected",
      error: null,
      address: "https://build-box.example",
    },
  ],
  serverConfigs: {
    "remote-env": ServerConfigFixtures.serverConfig({
      providers: [
        {
          instanceId: "codex",
          driver: "codex",
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-12-07T12:00:00.000Z",
          models: [],
          mcpStartupFailures: [
            { name: "tracker", canDisable: true, definedBy: "agent", projectId: null },
          ],
        },
      ],
    }),
  },
  server: { shell: shellOn(memoryEnvironmentId, "proj-local", "t3code", "Local thread") },
});

it.effect("settings points at an MCP server that failed to start, as apps/web (#54291)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* router.push(AppRoute.SettingsSection({ params: { section: "general" } }));
    yield* play.click(HtmlLocator.role("button", { name: "1 MCP server needs attention" }));
    assert.strictEqual(router.location().url, "/settings/tools?machine=remote-env");
    yield* play.expect(Locator.text("Needs attention")).toExist();
    yield* play.expect(Locator.text("Failed to start in codex")).toExist();
  }).pipe(Effect.provide(mcpFailureOnBuildBox)),
);

it.effect("Sharing & access and Usage list an offline environment, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* router.push(AppRoute.SettingsSection({ params: { section: "access" } }));
    yield* play.expect(Locator.text("Showing access for")).toExist();
    yield* play.click(HtmlLocator.label("Environment"));
    yield* play
      .expect(HtmlLocator.role("option", { name: /^Build box/ }))
      .toHaveText(/Build box\s*Offline/);

    yield* router.push(AppRoute.Usage());
    yield* play.click(HtmlLocator.role("button", { name: /environments/ }));
    yield* play.expect(HtmlLocator.role("menuitemcheckbox", { name: /^Build box/ })).toExist();
  }).pipe(Effect.provide(offlineMachine)),
);

// The build box's owner set a cloud icon on it, which apps/web shows wherever it is listed.
const cloudBuildBox = LayersFixtures.makeTest({
  url: "/",
  environments: [
    LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
    {
      environmentId: EnvironmentId.make("remote-env"),
      label: "Build box",
      primary: false,
      phase: "connected",
      error: null,
      address: "https://build-box.example",
    },
  ],
  serverConfigs: {
    "remote-env": ServerConfigFixtures.serverConfig({
      environment: { environmentId: "remote-env", label: "Build box" },
      settings: { environmentIcon: "cloud" },
    }),
  },
  server: { shell: shellOn(memoryEnvironmentId, "proj-local", "t3code", "Local thread") },
});

it.effect("settings environment pickers show each environment's own icon, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    // lucide's Cloud, which resolveEnvironmentMachineKind gives for the icon set on the box.
    const cloud = Locator.attr("d", "M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z");

    yield* router.push(AppRoute.SettingsSection({ params: { section: "threads" } }));
    yield* play.click(HtmlLocator.role("button", { name: /^Environment scope: / }));
    const buildBox = HtmlLocator.role("menuitem", { name: /^Build box/ });
    yield* play.expect(Locator.inside(buildBox, cloud)).toExist();
  }).pipe(Effect.provide(cloudBuildBox)),
);

// The same box while offline: apps/web shows the icon from the config it cached last time.
const offlineCloudBuildBox = LayersFixtures.makeTest({
  url: "/",
  environments: [
    LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
    {
      environmentId: EnvironmentId.make("remote-env"),
      label: "Build box",
      primary: false,
      phase: "offline",
      error: null,
      address: "https://build-box.example",
    },
  ],
  serverConfigs: {
    "remote-env": ServerConfigFixtures.serverConfig({
      environment: { environmentId: "remote-env", label: "Build box" },
      settings: { environmentIcon: "cloud" },
    }),
  },
  server: { shell: shellOn(memoryEnvironmentId, "proj-local", "t3code", "Local thread") },
});

it.effect("Environments shows an offline environment's cached icon, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    const cloud = Locator.attr("d", "M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z");

    yield* router.push(AppRoute.SettingsSection({ params: { section: "connections" } }));
    yield* play.expect(Locator.text("Build box")).toExist();
    yield* play.expect(cloud).toExist();
  }).pipe(Effect.provide(offlineCloudBuildBox)),
);

// Two servers on one host, both called Build box: only their full addresses tell them apart.
const twinBoxes = LayersFixtures.makeTest({
  url: "/",
  environments: [
    LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
    ...(["one", "two"] as const).map((name) => ({
      environmentId: EnvironmentId.make(`box-${name}`),
      label: "Build box",
      primary: false,
      phase: "connected" as const,
      error: null,
      address: `https://build-box.example/${name}`,
    })),
  ],
  seeds: Object.fromEntries(
    (["one", "two"] as const).map((name) => [
      `box-${name}`,
      {
        shell: shellOn(
          EnvironmentId.make(`box-${name}`),
          `proj-${name}`,
          `t3code-${name}`,
          `Box ${name} thread`,
        ),
      },
    ]),
  ),
  server: { shell: shellOn(memoryEnvironmentId, "proj-local", "t3code", "Local thread") },
});

it.effect("the scope picker tells same-named environments on one host apart, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* router.push(
      AppRoute.SettingsSection({
        params: { section: "labs" },
        search: { machine: EnvironmentId.make("box-two") },
      }),
    );
    const scope = HtmlLocator.role("button", {
      name: "Environment scope: Build box · https://build-box.example/two",
    });
    yield* play.click(scope);
    yield* play
      .expect(
        HtmlLocator.role("menuitem", { name: /^Build box\s*https:\/\/build-box\.example\/one/ }),
      )
      .toExist();
  }).pipe(Effect.provide(twinBoxes)),
);

it.effect("Settings links carry the scope as apps/web's machine search", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    const remote = EnvironmentId.make("remote-env");
    const search = () => {
      // The router reads untyped; this app's routes are AppRoute's.
      const route = router.location().route as AppRoute;
      return route._tag === "SettingsSection" ? route.search : null;
    };

    // A pasted link's machine scopes the page.
    yield* router.push(
      AppRoute.SettingsSection({ params: { section: "labs" }, search: { machine: remote } }),
    );
    const scope = HtmlLocator.role("button", { name: /^Environment scope: / });
    yield* play
      .expect(HtmlLocator.role("button", { name: "Environment scope: Build box" }))
      .toExist();

    // Picking an environment writes it, and a section change keeps it.
    yield* play.click(scope);
    yield* play.click(HtmlLocator.role("menuitem", { name: /^Local/ }));
    yield* play.expect(HtmlLocator.role("button", { name: "Environment scope: Local" })).toExist();
    assert.strictEqual(search()?.machine, memoryEnvironmentId);
    yield* play.click(HtmlLocator.role("button", { name: "Threads" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Environment scope: Local" })).toExist();
    assert.strictEqual(search()?.machine, memoryEnvironmentId);

    // A link naming only an environment gains its machine, as a provider setup link does.
    yield* router.push(
      AppRoute.SettingsSection({ params: { section: "labs" }, search: { environmentId: remote } }),
    );
    yield* play
      .expect(HtmlLocator.role("button", { name: "Environment scope: Build box" }))
      .toExist();
    assert.strictEqual(search()?.machine, remote);
  }).pipe(Effect.provide(twoMachines)),
);

it.effect("the settings scope lists pinned environments in the registry's order, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* router.push(AppRoute.SettingsSection({ params: { section: "labs" } }));
    yield* play.click(HtmlLocator.role("button", { name: /^Environment scope: / }));
    const rows = HtmlLocator.role("menuitem", { name: /^(Local|Build box)/ });
    yield* play.expect(rows).toExist();
    const firstRow = Locator.make("the first environment row", (root) =>
      Locator.all(root, rows).slice(0, 1),
    );
    yield* play.expect(firstRow).toHaveText(/Build box/);
  }).pipe(Effect.provide(twoPinnedMachines)),
);

const hebrewMachine = LayersFixtures.makeTest({
  url: "/",
  environments: [
    LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
    {
      environmentId: EnvironmentId.make("remote-env"),
      label: "שרת בנייה",
      primary: false,
      phase: "connected",
      error: null,
      address: "https://build-box.example",
    },
  ],
  seeds: {
    "remote-env": {
      shell: shellOn(EnvironmentId.make("remote-env"), "proj-box", "t3code-box", "Box thread"),
    },
  },
  server: { shell: shellOn(memoryEnvironmentId, "proj-local", "t3code", "Local thread") },
});

it.effect("a right-to-left machine name reads in order in the Run on picker, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(Locator.text("Local thread")).toExist();
    yield* router.push(AppRoute.NewThread());
    yield* play.click(HtmlLocator.role("button", { name: "Run on" }));
    yield* play
      .expect(
        Locator.inside(HtmlLocator.role("menu", { name: "Run on" }), Locator.text("שרת בנייה")),
      )
      .toHaveAttribute("dir", "rtl");
  }).pipe(Effect.provide(hebrewMachine)),
);

it.effect(
  "a right-to-left machine name reads in order in the Sharing & access picker, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* router.push(AppRoute.SettingsSection({ params: { section: "access" } }));
      const picker = HtmlLocator.label("Environment");
      yield* play.click(picker);
      yield* play.click(HtmlLocator.role("option", { name: "שרת בנייה" }));
      yield* play
        .expect(Locator.inside(picker, Locator.text("שרת בנייה")))
        .toHaveAttribute("dir", "rtl");
    }).pipe(Effect.provide(hebrewMachine)),
);
