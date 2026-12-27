import { render } from "../../../test/render";
import { RegistryProvider } from "@effect/atom-react";
import {
  AuthFilesystemReadScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type FilesystemBrowseResult,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { initializeI18n } from "~/i18n/initializeI18n";

import "~/index.css";

interface MockTargetEnv {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly os: "linux" | "darwin" | "windows";
  readonly settings: typeof DEFAULT_SERVER_SETTINGS;
  readonly newProjectsRoot: string;
  readonly homeDirectory: string;
  readonly canReadFiles: boolean;
  readonly canWriteSettings: boolean;
}

const state = vi.hoisted(() => ({
  environments: [] as MockTargetEnv[],
  browseResults: new Map<string, FilesystemBrowseResult>(),
  updateScoped: vi.fn(),
  updateSingleServer: vi.fn(),
}));

vi.mock(import("../../state/filesystem"), async (original) => {
  const actual = await original();
  const browseFamily = Atom.family(
    (request: { environmentId: EnvironmentId; input: { partialPath: string } }) =>
      Atom.make(() => {
        const key = `${request.environmentId}:${request.input.partialPath}`;
        const value = state.browseResults.get(key) ?? {
          parentPath: request.input.partialPath.replace(/\/+$/, "") || "/",
          entries: [],
        };
        return { _tag: "Success" as const, value, waiting: false };
      }),
  );
  return {
    ...actual,
    filesystemEnvironment: {
      ...actual.filesystemEnvironment,
      browse: browseFamily as never,
    },
    useFilesystemReadAccess: ((environmentId: EnvironmentId | null) => {
      const env = state.environments.find((entry) => entry.environmentId === environmentId);
      const allowed = env?.canReadFiles ?? false;
      return {
        canReadFiles: allowed,
        isPending: false,
        error: allowed ? null : "This connection lacks permission to browse host folders.",
      };
    }) as never,
  };
});

vi.mock(import("../../state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentsWithScope: ((
      environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
      scope: string,
    ) =>
      new Set(
        environments
          .filter((entry) => {
            const found = state.environments.find(
              (candidate) => candidate.environmentId === entry.environmentId,
            );
            if (!found) return false;
            return scope === AuthFilesystemReadScope ? found.canReadFiles : found.canWriteSettings;
          })
          .map((entry) => entry.environmentId),
      )) as never,
    useEnvironmentScope: ((environmentId: EnvironmentId | null, scope: string) => {
      const found = state.environments.find((entry) => entry.environmentId === environmentId);
      if (!found) return false;
      return scope === AuthSettingsWriteScope ? found.canWriteSettings : found.canReadFiles;
    }) as never,
    readEnvironmentScope: ((environmentId: EnvironmentId, scope: string) => {
      const found = state.environments.find((entry) => entry.environmentId === environmentId);
      if (!found) return false;
      return scope === AuthFilesystemReadScope ? found.canReadFiles : found.canWriteSettings;
    }) as never,
  };
});

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.updateSingleServer) as never,
}));

vi.mock(import("../../state/use-atom-query-runner"), async (original) => ({
  ...(await original()),
  useAtomQueryRunner: (() => vi.fn().mockResolvedValue({ _tag: "Success", value: null })) as never,
}));

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => {
    const connectedEnvironments = state.environments.map((env) => ({
      environmentId: env.environmentId,
      label: env.label,
      displayUrl: `https://${env.environmentId}.local`,
      connection: { phase: "connected" as const },
      serverConfig: {
        settings: env.settings,
        newProjectsRoot: env.newProjectsRoot,
        homeDirectory: env.homeDirectory,
        environment: {
          platform: { os: env.os, machine: "server" as const },
          capabilities: { newProjectsDirectory: true },
        },
      },
    }));
    return {
      scope: {
        kind: connectedEnvironments.length > 1 ? "all" : "environment",
        environmentIds: connectedEnvironments.map((env) => env.environmentId),
      },
      environments: connectedEnvironments,
      connectedEnvironments,
      environment: connectedEnvironments[0] ?? null,
      targets: connectedEnvironments.map((env) => ({
        environmentId: env.environmentId,
        label: env.label,
        projectId: null,
        settings: env.serverConfig.settings,
        sources: {},
      })),
      target: null,
    };
  }) as never,
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => state.environments[0]?.settings ?? DEFAULT_SERVER_SETTINGS) as never,
  useScopedSettingsMixed: ((keys: readonly string[]) => {
    if (state.environments.length <= 1) return false;
    const first = state.environments[0]!;
    return state.environments.some((env) =>
      keys.some(
        (key) =>
          env.settings[key as keyof typeof DEFAULT_SERVER_SETTINGS] !==
          first.settings[key as keyof typeof DEFAULT_SERVER_SETTINGS],
      ),
    );
  }) as never,
  useUpdateScopedSettings: () => state.updateScoped,
}));

vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsSection: (({ title, children }: { title: ReactNode; children: ReactNode }) => (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  )) as never,
  SettingsRow: (({
    title,
    description,
    status,
    resetAction,
    control,
  }: {
    title: ReactNode;
    description?: ReactNode;
    status?: ReactNode;
    resetAction?: ReactNode;
    control?: ReactNode;
  }) => (
    <div>
      <h3>{title}</h3>
      {description}
      {resetAction}
      {status}
      {control}
    </div>
  )) as never,
}));

import { NewProjectsSettingsSection } from "./NewProjectsSettings";

const hostA = EnvironmentId.make("host-linux");
const hostB = EnvironmentId.make("host-mac");

function setup() {
  initializeI18n(() => {});
  state.browseResults.clear();
  state.updateScoped.mockReset();
  state.updateSingleServer.mockReset();
  state.updateSingleServer.mockResolvedValue({ _tag: "Success", value: DEFAULT_SERVER_SETTINGS });
  state.environments = [
    {
      environmentId: hostA,
      label: "Linux Box",
      os: "linux",
      settings: { ...DEFAULT_SERVER_SETTINGS },
      newProjectsRoot: "/home/dev/.agentvela/projects",
      homeDirectory: "/home/dev",
      canReadFiles: true,
      canWriteSettings: true,
    },
  ];
}

it("rejects bare relative newProjectsDirectory in UI while accepting ~/ paths", async () => {
  setup();
  await using screen = await render(
    <RegistryProvider>
      <NewProjectsSettingsSection />
    </RegistryProvider>,
  );

  const input = screen.getByRole("textbox", { name: "New projects directory" });
  await userEvent.click(input);
  await userEvent.type(input, "relative/projects{Enter}");

  await expect
    .element(screen.getByText("Enter an absolute path or a path starting with ~."))
    .toBeInTheDocument();
  await expect.element(input).toHaveValue("relative/projects");
  expect(state.updateScoped).not.toHaveBeenCalled();

  await userEvent.clear(input);
  await userEvent.type(input, "~/codes{Enter}");

  expect(state.updateScoped).toHaveBeenCalledWith({ newProjectsDirectory: "~/codes" });
});

it("browses a chosen host under All environments and saves only to that host, surfacing nested Git warnings", async () => {
  setup();
  state.environments = [
    ...state.environments,
    {
      environmentId: hostB,
      label: "Mac Studio",
      os: "darwin",
      settings: { ...DEFAULT_SERVER_SETTINGS },
      newProjectsRoot: "/Users/dev/.agentvela/projects",
      homeDirectory: "/Users/dev",
      canReadFiles: true,
      canWriteSettings: true,
    },
  ];
  state.browseResults.set(`${hostA}:~/`, {
    parentPath: "/home/dev",
    entries: [{ name: "codes", fullPath: "/home/dev/codes" }],
  });
  state.browseResults.set(`${hostB}:~/`, {
    parentPath: "/Users/dev",
    entries: [{ name: "existing-repo", fullPath: "/Users/dev/existing-repo" }],
  });
  state.browseResults.set(`${hostB}:~/existing-repo/`, {
    parentPath: "/Users/dev/existing-repo",
    entries: [],
    repositoryRoot: "/Users/dev/existing-repo",
  });

  await using screen = await render(
    <RegistryProvider>
      <NewProjectsSettingsSection />
    </RegistryProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Browse new projects directory" }));

  const hostTrigger = screen.getByRole("combobox", { name: "Machine to browse" });
  await userEvent.click(hostTrigger);
  await userEvent.click(screen.getByRole("option", { name: "Mac Studio" }));

  await userEvent.click(screen.getByRole("button", { name: "existing-repo" }));

  await expect
    .element(screen.getByText(/This path is inside existing Git repository/))
    .toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Use ~/existing-repo" }));

  expect(state.updateSingleServer).toHaveBeenCalledExactlyOnceWith({
    environmentId: hostB,
    input: { patch: { newProjectsDirectory: "~/existing-repo" } },
  });
  expect(state.updateScoped).not.toHaveBeenCalled();
});

it("disables Browse when the connection lacks filesystem:read permission", async () => {
  setup();
  state.environments = [{ ...state.environments[0]!, canReadFiles: false }];

  await using screen = await render(
    <RegistryProvider>
      <NewProjectsSettingsSection />
    </RegistryProvider>,
  );

  await expect
    .element(screen.getByRole("button", { name: "Browse new projects directory" }))
    .toBeDisabled();
  await expect
    .element(screen.getByRole("button", { name: "Browse add project base directory" }))
    .toBeDisabled();
});
