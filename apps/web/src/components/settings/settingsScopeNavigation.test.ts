import { EnvironmentId, ScheduledTaskId } from "@t2code/contracts/baseSchemas";
import { ProviderInstanceId } from "@t2code/contracts/providerInstance";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, redirect, type ParsedLocation } from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";
import { redirectSettingsEntry, retainSettingsScope, validateSettingsRouteSearch } from "./settingsScopeNavigation";

import { resolveSettingsScope } from "./settingsScope";

import { Route as ProvidersRoute } from "../../routes/_chat.settings.providers";
import { Route as SettingsScheduledTasksRoute } from "../../routes/_chat.settings.scheduled-tasks";
import { Route as ScheduledTasksRoute } from "../../routes/scheduled-tasks";

const checkoutSearch = {
  project: "repository:t2code",
  machine: "remote-server",
  checkout: "remote-server:/home/user/T2 Code",
};

function createSettingsRouter(initialEntry = "/settings/general") {
  const root = createRootRoute();
  const settings = createRoute({
    getParentRoute: () => root,
    path: "settings",
    validateSearch: validateSettingsRouteSearch,
    search: { middlewares: [retainSettingsScope] },
    beforeLoad: ({ location }) => {
      if (location.pathname === "/settings") {
        throw redirect({ to: "/settings/general", replace: true });
      }
    },
  });
  const general = createRoute({ getParentRoute: () => settings, path: "general" });
  const projects = createRoute({ getParentRoute: () => settings, path: "projects" });
  const integrations = createRoute({ getParentRoute: () => settings, path: "integrations" });
  const sourceControl = createRoute({ getParentRoute: () => settings, path: "source-control" });
  const providers = createRoute({
    getParentRoute: () => settings,
    path: "providers",
    validateSearch: ProvidersRoute.options.validateSearch,
  });
  // The real top-level routes: the settings path now redirects to them. The
  // `as never` casts mirror the generated route tree's route wiring.
  const scheduledTasksRedirect = SettingsScheduledTasksRoute.update({
    path: "scheduled-tasks",
    getParentRoute: () => settings,
  } as never);
  const scheduledTasksTopLevel = ScheduledTasksRoute.update({
    id: "/scheduled-tasks",
    beforeLoad: undefined,
    path: "/scheduled-tasks",
    getParentRoute: () => root,
  } as never);
  const legacyProject = createRoute({
    getParentRoute: () => root,
    path: "projects/$projectKey",
    beforeLoad: ({ params }) => {
      throw redirect({
        to: "/settings/projects",
        search: { project: params.projectKey, machine: undefined },
        replace: true,
      });
    },
  });
  return createRouter({
    routeTree: root.addChildren([
      settings.addChildren([
        general,
        projects,
        integrations,
        sourceControl,
        providers,
        scheduledTasksRedirect,
      ]),
      legacyProject,
      scheduledTasksTopLevel,
    ]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
}

describe("settings scope navigation", () => {
  it.each([
    ["/settings", "/settings/general"],
    ["/settings/", "/settings/general"],
    ["/settings/integrations/", "/settings/browser"],
  ])("redirects %s to %s", (pathname, to) => {
    const location = { pathname, hash: "" } as ParsedLocation;
    expect(() => redirectSettingsEntry({ location })).toThrow(
      expect.objectContaining({ options: expect.objectContaining({ to }) }),
    );
  });

  it("sends a root settings link to the page that holds its anchor", async () => {
    const root = createRootRoute();
    const settings = createRoute({
      getParentRoute: () => root,
      path: "settings",
      beforeLoad: redirectSettingsEntry,
    });
    const router = createRouter({
      routeTree: root.addChildren([
        settings.addChildren(
          ["general", "access"].map((path) =>
            createRoute({ getParentRoute: () => settings, path }),
          ),
        ),
      ]),
      history: createMemoryHistory({ initialEntries: ["/settings/access"] }),
    });
    await router.navigate({ href: "/settings#authorized-clients" });
    expect(router.state.redirect?.options.href).toBe("/settings/general#authorized-clients");
    await router.navigate({ href: "/settings/general#authorized-clients" });
    expect(router.state.redirect?.options.href).toBe("/settings/access#authorized-clients");
  });

  it("clears a checkout when selecting all environments and all projects", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings/general", search: checkoutSearch, hash: "old-setting" });
    await router.navigate({
      to: "/settings/general",
      search: { project: undefined, machine: undefined, checkout: undefined },
      hash: "",
    });
    expect(router.state.location.search).toEqual({});
    expect(router.state.location.hash).toBe("");
  });

  it("preserves the checkout through category and settings-search navigation", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings/general", search: checkoutSearch, hash: "new-threads" });
    await router.navigate({ to: "/settings/integrations", hash: "", replace: true });
    expect(router.state.location.search).toEqual(checkoutSearch);
    expect(router.state.location.hash).toBe("");
    await router.navigate({ to: "/settings/source-control", hash: "source-control-writing-style" });
    expect(router.state.location.search).toEqual(checkoutSearch);
    expect(router.state.location.hash).toBe("source-control-writing-style");
    await router.navigate({ to: "/settings/projects", hash: "project-defaults" });
    expect(router.state.location.search).toEqual(checkoutSearch);
  });
  it.each(["/settings/scheduled-tasks"] as const)(
    "keeps %s when regrouping or selecting a target from the shared settings layout",
    async (to) => {
      const router = createSettingsRouter();
      await router.navigate({ to, search: checkoutSearch });

      const regroupedCheckout = { ...checkoutSearch, project: "separate:t2code" };
      await router.navigate({
        from: "/settings",
        to: router.state.location.pathname,
        search: () => regroupedCheckout,
        replace: true,
        hashScrollIntoView: false,
      });
      expect(router.state.location.pathname).toBe(to);
      expect(router.state.location.search).toEqual(regroupedCheckout);
      expect(router.state.redirect).toBeUndefined();

      await router.navigate({
        from: "/settings",
        to: router.state.location.pathname,
        search: () => ({ machine: "another-server" }),
        hash: "",
        resetScroll: false,
      });
      expect(router.state.location.pathname).toBe(to);
      expect(router.state.location.search).toEqual({ machine: "another-server" });
      expect(router.state.location.hash).toBe("");

      const selectedCheckout = {
        project: "another-project",
        machine: "another-server",
        checkout: "another-server:/home/user/Another checkout",
      };
      await router.navigate({
        from: "/settings",
        to: router.state.location.pathname,
        search: () => selectedCheckout,
        hash: "requested-setting",
      });
      expect(router.state.location.pathname).toBe(to);
      expect(router.state.location.search).toEqual(selectedCheckout);
      expect(router.state.location.hash).toBe("requested-setting");
    },
  );


  it.each(["/settings/projects", "/settings/integrations", "/settings/source-control"] as const)(
    "keeps %s when regrouping or selecting a target from the shared settings layout",
    async (to) => {
      const router = createSettingsRouter();
      await router.navigate({ to, search: checkoutSearch });

      const regroupedCheckout = { ...checkoutSearch, project: "separate:t2code" };
      await router.navigate({
        from: "/settings",
        to: router.state.location.pathname,
        search: () => regroupedCheckout,
        replace: true,
        hashScrollIntoView: false,
      });
      expect(router.state.location.pathname).toBe(to);
      expect(router.state.location.search).toEqual(regroupedCheckout);
      expect(router.state.redirect).toBeUndefined();

      await router.navigate({
        from: "/settings",
        to: router.state.location.pathname,
        search: () => ({ machine: "another-server" }),
        hash: "",
        resetScroll: false,
      });
      expect(router.state.location.pathname).toBe(to);
      expect(router.state.location.search).toEqual({ machine: "another-server" });
      expect(router.state.location.hash).toBe("");

      const selectedCheckout = {
        project: "another-project",
        machine: "another-server",
        checkout: "another-server:/home/user/Another checkout",
      };
      await router.navigate({
        from: "/settings",
        to: router.state.location.pathname,
        search: () => selectedCheckout,
        hash: "requested-setting",
      });
      expect(router.state.location.pathname).toBe(to);
      expect(router.state.location.search).toEqual(selectedCheckout);
      expect(router.state.location.hash).toBe("requested-setting");
    },
  );

  it("honors an explicit provider environment and drops its instance on category navigation", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings/general", search: checkoutSearch });
    await router.navigate({
      to: "/settings/providers",
      search: {
        environmentId: EnvironmentId.make("provider-server"),
        instanceId: ProviderInstanceId.make("codex-work"),
      },
    });
    expect(router.state.location.search).toEqual({
      machine: "provider-server",
      environmentId: "provider-server",
      instanceId: "codex-work",
    });
    await router.navigate({ to: "/settings/general", hash: "" });
    expect(router.state.location.search).toEqual({ machine: "provider-server" });
  });

  it("preserves the environment from an initially loaded legacy provider URL", async () => {
    const router = createSettingsRouter(
      "/settings/providers?environmentId=provider-server&instanceId=codex-work",
    );
    await router.load();
    await router.navigate({ to: "/settings/general" });
    expect(router.state.location.search).toEqual({ machine: "provider-server" });
  });

  it.each(["my%20codex", "1codex"])(
    "ignores the invalid provider instance id %s instead of erroring the page",
    async (instanceId) => {
      const router = createSettingsRouter();
      await router.navigate({
        href: `/settings/providers?environmentId=provider-server&instanceId=${instanceId}`,
      });
      const match = router.state.matches.at(-1);
      expect(match).toMatchObject({ status: "success", error: undefined });
      expect(match?.search).toEqual({
        machine: "provider-server",
        environmentId: "provider-server",
      });
    },
  );

  it("retains an explicit unavailable target rather than reviving the previous environment", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings/general", search: { machine: "online" } });
    await router.navigate({ to: "/settings/general", search: { machine: "removed" } });
    expect(router.state.location.search).toEqual({ machine: "removed" });
    expect(
      resolveSettingsScope(
        router.state.location.search,
        [],
        [{ environmentId: EnvironmentId.make("online"), label: "Online" }],
      ),
    ).toMatchObject({
      kind: "unavailable",
      reason: "environment-missing",
      environmentIds: [],
    });
  });

  it("preserves escaped checkout identifiers across reload and browser history", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings/general", search: checkoutSearch });
    const checkoutHref = router.state.location.href;
    await router.navigate({ to: "/settings/general", search: { machine: "another" } });
    router.history.back();
    await router.load();
    expect(router.state.location.search).toEqual(checkoutSearch);
    const reloaded = createSettingsRouter(checkoutHref);
    await reloaded.load();
    expect(reloaded.state.location.search).toEqual(checkoutSearch);
    await reloaded.navigate({ to: "/settings/integrations", hash: "agent-browser-access" });
    expect(reloaded.state.location.search).toEqual(checkoutSearch);
  });

  it("redirects legacy project links without carrying the prior checkout scope", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings/general", search: checkoutSearch });
    await router.navigate({
      to: "/projects/$projectKey",
      params: { projectKey: "legacy-project" },
    });
    expect(router.state.redirect).not.toBeUndefined();
    await router.navigate(router.state.redirect!.options);
    expect(router.state.location.pathname).toBe("/settings/projects");
    expect(router.state.location.search).toEqual({ project: "legacy-project" });
  });

  it("keeps scope through the settings index redirect", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings", search: { machine: "remote-server" } });
    expect(router.state.redirect).not.toBeUndefined();
    await router.navigate(router.state.redirect!.options);
    expect(router.state.location.pathname).toBe("/settings/general");
    expect(router.state.location.search).toEqual({ machine: "remote-server" });
  });

  it("drops boolean, numeric, and blank scope params and keeps legacy environmentId fallback", async () => {
    for (const [url, expected] of [
      ["/settings/integrations?checkout=true", {}],
      ["/settings/integrations?project=123&machine=456&checkout=789", {}],
      ["/settings/integrations?project=%20&machine=%20&checkout=%20", {}],
      ["/settings/integrations?project=t3code&checkout=true", { project: "t3code" }],
      [
        "/settings/providers?environmentId=provider-server&machine=123",
        { machine: "provider-server" },
      ],
      [
        "/settings/providers?environmentId=provider-server&project=%20",
        { machine: "provider-server" },
      ],
      ["/settings/providers?environmentId=%20", {}],
    ] as const) {
      const router = createSettingsRouter(url);
      const matched = router.matchRoutes(router.latestLocation).at(-1)?.search;
      expect(matched).toBeDefined();
      expect(matched?.project).toBe("project" in expected ? expected.project : undefined);
      expect(matched?.machine).toBe("machine" in expected ? expected.machine : undefined);
      expect(matched?.checkout).toBeUndefined();
      // Navigate straight from the uncleaned URL to exercise retainSettingsScope on client navigation.
      await router.navigate({ to: "/settings/source-control" });
      expect(router.state.location.search).toEqual(expected);
    }
  });
});

describe("scheduled task scope navigation", () => {
  it("opens a task link on its owning environment, then clears the task when changing filters", async () => {
    const router = createSettingsRouter();
    await router.navigate({
      to: "/settings/scheduled-tasks",
      search: {
        environmentId: EnvironmentId.make("remote-server"),
        taskId: ScheduledTaskId.make("task-1"),
      },
    });
    expect(router.state.redirect).not.toBeUndefined();
    await router.navigate(router.state.redirect!.options);
    expect(router.state.location.pathname).toBe("/scheduled-tasks");
    expect(router.state.location.search).toEqual({
      machine: "remote-server",
      environmentId: "remote-server",
      taskId: "task-1",
    });
    await router.navigate({
      from: "/scheduled-tasks",
      to: router.state.location.pathname,
      search: () => ({ machine: undefined, project: undefined, checkout: undefined }),
    });
    expect(router.state.matches.at(-1)?.search).toEqual({});
  });

  it("keeps the scope when leaving scheduled tasks with its search", async () => {
    const router = createSettingsRouter("/settings/general?machine=remote-server");
    await router.navigate({ to: "/settings/scheduled-tasks" });
    await router.navigate({
      from: "/settings",
      to: "/settings/source-control",
      search: (prev) => prev,
    });
    expect(router.state.location.search).toEqual({ machine: "remote-server" });
  });

  it("drops numeric, boolean, and blank taskId and environmentId params instead of leaking raw search values", async () => {
    for (const [url, expectedMatched, expectedNavigated] of [
      ["/settings/scheduled-tasks?taskId=123", {}, {}],
      ["/settings/scheduled-tasks?taskId=%20", {}, {}],
      ["/settings/scheduled-tasks?environmentId=123&taskId=true", {}, {}],
      [
        "/settings/scheduled-tasks?environmentId=remote-server&taskId=123",
        { machine: "remote-server", environmentId: "remote-server" },
        { machine: "remote-server" },
      ],
      ["/settings/scheduled-tasks?environmentId=%20&taskId=task-1", { taskId: "task-1" }, {}],
    ] as const) {
      const router = createSettingsRouter(url);
      const matched = router.matchRoutes(router.latestLocation).at(-1)?.search;
      expect(matched).toBeDefined();
      expect(matched?.machine).toBe(
        "machine" in expectedMatched ? expectedMatched.machine : undefined,
      );
      expect(matched?.environmentId).toBe(
        "environmentId" in expectedMatched ? expectedMatched.environmentId : undefined,
      );
      expect(matched?.taskId).toBe(
        "taskId" in expectedMatched ? expectedMatched.taskId : undefined,
      );
      await router.navigate({ to: "/settings/source-control" });
      expect(router.state.location.search).toEqual(expectedNavigated);
    }
  });

  it("keeps the project and checkout filters when entering scheduled tasks", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings/projects", search: checkoutSearch });
    await router.navigate({ to: "/settings/scheduled-tasks" });
    // The redirect carries the scope the settings route retained.
    expect(router.state.redirect).not.toBeUndefined();
    await router.navigate(router.state.redirect!.options);
    expect(router.state.location.pathname).toBe("/scheduled-tasks");
    expect(router.state.location.search).toEqual(checkoutSearch);
  });
});
