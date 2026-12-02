import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { CommandPalette } from "../components/CommandPalette";
import { retainThreadOverlaysForThread } from "../components/chat/threadOverlayRetention";
import { projectEnvironment } from "./projects";
import { openThreadWorkspaceDialog } from "./threadWorkspace";

const scopes = vi.hoisted(() => ({
  moveWorkspace: vi.fn(),
}));

vi.mock("./use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === projectEnvironment.moveThreadWorkspace
      ? scopes.moveWorkspace
      : async () => ({ _tag: "Success", value: undefined }),
}));
vi.mock("./environments", async (original) => ({
  ...(await original<typeof import("./environments")>()),
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "local",
        label: "Local",
        connection: { phase: "connected" },
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
        serverConfig: {
          environment: { platform: { os: "linux" }, capabilities: {} },
          settings: { addProjectBaseDirectory: "/workspace/" },
        },
      },
    ],
  }),
  usePrimaryEnvironmentId: () => "local",
}));
vi.mock("./session", async (original) => ({
  ...(await original<typeof import("./session")>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("./filesystem", async (original) => ({
  ...(await original<typeof import("./filesystem")>()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));

const threadA = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread"));
const threadB = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("other-thread"));
const folderField = () => page.getByPlaceholder("Choose a workspace folder");

it("closes the workspace folder picker when the route leaves its thread", async () => {
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openThreadWorkspaceDialog(threadA, "project-directory"));

  await act(() => retainThreadOverlaysForThread(scopedThreadKey(threadA)));
  await expect.element(folderField()).toBeVisible();

  await act(() => retainThreadOverlaysForThread(scopedThreadKey(threadB)));
  await vi.waitFor(() =>
    expect(folderField().query(), "workspace folder picker stays open").toBeNull(),
  );
});
