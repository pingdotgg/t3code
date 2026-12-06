import {
  AcpRegistryOperationError,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";

const commands = vi.hoisted(() => ({
  list: vi.fn(),
  import: vi.fn(),
  getOwner: vi.fn(),
  delete: vi.fn(),
  listProviders: vi.fn(),
  setProvider: vi.fn(),
  disableProvider: vi.fn(),
  logout: vi.fn(),
}));
const grants = vi.hoisted(() => ({ scopes: new Set<string>() }));
const dialogs = vi.hoisted(() => ({ confirm: vi.fn() }));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: ((_id: unknown, scope: string) => grants.scopes.has(scope)) as never,
  readEnvironmentScope: ((_id: unknown, scope: string) => grants.scopes.has(scope)) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => {
  const { serverEnvironment } = await import("../../state/server");
  const byAtom = new Map<unknown, unknown>([
    [serverEnvironment.listAcpRegistrySessions, commands.list],
    [serverEnvironment.importAcpRegistrySession, commands.import],
    [serverEnvironment.getAcpRegistrySessionOwner, commands.getOwner],
    [serverEnvironment.deleteAcpRegistrySession, commands.delete],
    [serverEnvironment.listAcpRegistryProviders, commands.listProviders],
    [serverEnvironment.setAcpRegistryProvider, commands.setProvider],
    [serverEnvironment.disableAcpRegistryProvider, commands.disableProvider],
    [serverEnvironment.logoutAcpRegistry, commands.logout],
  ]);
  return {
    ...(await original()),
    useAtomCommand: ((atom: unknown) => byAtom.get(atom)) as never,
  };
});
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: () => ({ dialogs }) as never,
}));

import { AcpSessionManagementSection } from "./AcpSessionManagementSection";

const environmentId = EnvironmentId.make("remote-device");
const instanceId = ProviderInstanceId.make("acpRegistry_antigravity");
const projectId = ProjectId.make("project-antigravity");
const session = {
  sessionId: "native-session-1",
  cwd: "/workspace/antigravity",
  additionalDirectories: [],
  title: "Native Antigravity session",
  updatedAt: "2026-08-23T00:00:00Z",
  importedThreadId: null,
} as const;
const provider = {
  instanceId,
  driver: ProviderDriverKind.make("acpRegistry"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", canLogout: true },
  nativeSessions: { canList: true, canLoad: true, canResume: true, canDelete: true },
  configurableProviders: true,
  checkedAt: "2026-08-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
} satisfies ServerProvider;

const project = { id: projectId, title: "Antigravity", workspaceRoot: session.cwd };
const replacement = {
  id: ProjectId.make("replacement"),
  title: "Replacement",
  workspaceRoot: "/replacement",
};
type Projects = ComponentProps<typeof AcpSessionManagementSection>["projects"];

async function renderSection(options: { canList?: boolean; projects?: Projects } = {}) {
  const section = (projects = options.projects ?? [project]) => (
    <AcpSessionManagementSection
      environmentId={environmentId}
      instanceId={instanceId}
      provider={{
        ...provider,
        nativeSessions: { ...provider.nativeSessions, canList: options.canList ?? true },
      }}
      projects={projects}
      readOnly={false}
    />
  );
  const screen = await render(section());
  const button = (label: string) => {
    const found = [...screen.container.querySelectorAll("button")].find(
      (element) => element.textContent === label,
    );
    expect(found, `button ${label}`).toBeDefined();
    return found!;
  };
  return Object.assign(screen, {
    button,
    click: (label: string) => act(async () => button(label).click()),
    setProjects: (projects: Projects) => screen.rerender(section(projects)),
  });
}

function setup() {
  commands.getOwner.mockReset();
  grants.scopes = new Set(["orchestration:read", "orchestration:operate", "providers:manage"]);
  commands.list.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      sessions: [session],
      nextCursor: null,
      canLoad: true,
      canResume: true,
      canDelete: true,
    },
  });
  commands.import.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { threadId: ThreadId.make("thread-imported"), imported: true },
  });
  commands.delete.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { deleted: true },
  });
  commands.listProviders.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      providers: [
        {
          providerId: "google",
          supported: ["openai"],
          required: false,
          current: { apiType: "openai", baseUrl: "https://api.example.test/v1" },
        },
      ],
    },
  });
  commands.setProvider.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { configured: true },
  });
  commands.disableProvider.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { disabled: true },
  });
  commands.logout.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { loggedOut: true },
  });
  dialogs.confirm.mockReset().mockResolvedValue(true);
}

it.each([null, ThreadId.make("previous-owner")])(
  "opens the current native session owner when the listed owner is %s",
  async (importedThreadId) => {
    setup();
    commands.list.mockResolvedValueOnce({
      _tag: "Success",
      value: { sessions: [{ ...session, importedThreadId }], nextCursor: null },
    });
    await using screen = await renderSection();
    await screen.click("List sessions");
    await screen.click(importedThreadId === null ? "Import" : "Open thread");
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe("/remote-device/thread-imported"),
    );
  },
);

it("opens the replacement owner with read access without importing", async () => {
  setup();
  grants.scopes = new Set(["orchestration:read"]);
  commands.list.mockResolvedValueOnce({
    _tag: "Success",
    value: { sessions: [{ ...session, importedThreadId: ThreadId.make("previous-owner") }] },
  });
  commands.getOwner.mockResolvedValueOnce({
    _tag: "Success",
    value: { importedThreadId: ThreadId.make("local-owner") },
  });
  await using screen = await renderSection();
  await screen.click("List sessions");
  await screen.click("Open thread");
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/remote-device/local-owner"),
  );
  expect(commands.import).not.toHaveBeenCalled();
});

it("keeps Delete off and Import retryable after a failed history copy", async () => {
  setup();
  commands.import.mockResolvedValueOnce(
    AsyncResult.fail(
      new AcpRegistryOperationError({
        reason: "session_import_failed",
        message: "Could not import the ACP session history.",
        threadId: ThreadId.make("thread-history-pending"),
      }),
    ),
  );
  await using screen = await renderSection();
  await screen.click("List sessions");
  await screen.click("Import");
  await expect.element(screen.getByRole("button", { name: "Delete", exact: true })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Import", exact: true })).toBeEnabled();
});

it.each([true, false])(
  "enables project actions after projects arrive (sessions: %s)",
  async (canList) => {
    setup();
    await using screen = await renderSection({ canList, projects: [] });
    await screen.setProjects([project]);
    const action = screen.getByRole("button", {
      name: canList ? "List sessions" : "List providers",
    });
    await expect.element(action).toBeEnabled();
    if (!canList) {
      await expect.element(screen.getByRole("combobox")).not.toBeInTheDocument();
    }
    await action.click();
    if (canList) {
      await expect.element(screen.getByText(session.title)).toBeVisible();
      expect(commands.list).toHaveBeenCalledWith({
        environmentId,
        input: { instanceId, projectId },
      });
    } else {
      await expect
        .element(screen.getByRole("textbox", { name: "google base URL" }))
        .toHaveValue("https://api.example.test/v1");
      expect(commands.listProviders).toHaveBeenCalledWith({
        environmentId,
        input: { instanceId, projectId },
      });
    }
  },
);

it.each([true])(
  "preserves a valid selection and clears a removed project's data (sessions: %s)",
  async (canList) => {
    setup();
    const second = { id: ProjectId.make("second"), title: "Second", workspaceRoot: "/second" };
    commands.list.mockResolvedValue({
      _tag: "Success",
      value: { sessions: [session], nextCursor: "page-2" },
    });
    await using screen = await renderSection({ canList, projects: [project, second] });
    await screen.getByRole("combobox").click();
    if (canList) {
      // Keys sent before the popup takes focus only move focus onto the selected option.
      await expect.element(screen.getByRole("option", { name: "Antigravity" })).toHaveFocus();
      await userEvent.keyboard("{ArrowDown}{Enter}");
    } else await screen.getByRole("option", { name: "Second", exact: true }).click();
    await expect
      .element(
        screen.getByRole("combobox", {
          name: canList ? "Project for ACP sessions" : "Project for ACP providers",
        }),
      )
      .toHaveFocus();
    if (canList) await screen.getByRole("button", { name: "List sessions" }).click();
    await screen.getByRole("button", { name: "List providers" }).click();
    await userEvent.fill(
      screen.getByRole("textbox", { name: "google base URL" }),
      "https://draft.test",
    );
    await userEvent.fill(
      screen.getByLabelText("google write-only headers JSON"),
      '{"Secret":"draft"}',
    );

    await screen.setProjects([project, replacement, second]);
    await expect
      .element(
        screen.getByRole("combobox", {
          name: canList ? "Project for ACP sessions" : "Project for ACP providers",
        }),
      )
      .toHaveTextContent("Second");
    await expect
      .element(screen.getByRole("textbox", { name: "google base URL" }))
      .toHaveValue("https://draft.test");
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    expect(commands.setProvider).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        instanceId,
        projectId: second.id,
        providerId: "google",
        apiType: "openai",
        baseUrl: "https://draft.test",
        headers: { Secret: "draft" },
      },
    });

    await screen.setProjects([project]);
    await expect.element(screen.getByText(session.title)).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Load more" })).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("textbox", { name: "google base URL" }))
      .not.toBeInTheDocument();
    await screen.getByRole("button", { name: "List providers" }).click();
    expect(commands.listProviders).toHaveBeenLastCalledWith({
      environmentId,
      input: { instanceId, projectId },
    });
    await expect.element(screen.getByLabelText("google write-only headers JSON")).toHaveValue("");
    await expect
      .element(screen.getByRole("textbox", { name: "google base URL" }))
      .toHaveValue("https://api.example.test/v1");

    await screen.setProjects([second, project]);
    await expect
      .element(
        screen.getByRole("combobox", {
          name: canList ? "Project for ACP sessions" : "Project for ACP providers",
        }),
      )
      .toHaveTextContent("Antigravity");
    await expect
      .element(screen.getByRole("textbox", { name: "google base URL" }))
      .toHaveValue("https://api.example.test/v1");

    await screen.setProjects([]);
    await expect.element(screen.getByRole("button", { name: "List providers" })).toBeDisabled();
    await expect
      .element(screen.getByRole("textbox", { name: "google base URL" }))
      .not.toBeInTheDocument();
  },
);
