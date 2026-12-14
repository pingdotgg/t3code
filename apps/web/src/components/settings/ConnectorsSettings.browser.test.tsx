import { ConnectorId, EnvironmentId, type Connector } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

const environmentId = EnvironmentId.make("local-dev");

const mocks = vi.hoisted(() => ({
  connectors: [] as ReadonlyArray<Connector>,
  openExternal: vi.fn<(url: string) => Promise<void>>(async () => undefined),
  startGoogleSignIn: vi.fn(),
  startOAuthSignIn: vi.fn(),
  waitForSignIn: vi.fn(),
}));

const canManageAtom = Atom.make(true);

vi.mock("~/state/connectors", () => ({
  connectorEnvironment: {
    list: () => ({ key: "connectors.list" }),
    save: { permissionAtom: () => canManageAtom },
    remove: { id: "remove" },
    refresh: { id: "refresh" },
    startGoogleSignIn: { id: "startGoogleSignIn" },
    startOAuthSignIn: { id: "startOAuthSignIn" },
    waitForSignIn: { id: "waitForSignIn" },
  },
}));

vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({
    data: { connectors: mocks.connectors },
    error: null,
  }),
}));

vi.mock("~/state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/environments")>()),
  useEnvironmentHttpBaseUrl: () => "http://127.0.0.1:3773",
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: { readonly id?: string }) => {
    if (command.id === "startGoogleSignIn") return mocks.startGoogleSignIn;
    if (command.id === "startOAuthSignIn") return mocks.startOAuthSignIn;
    if (command.id === "waitForSignIn") return mocks.waitForSignIn;
    return vi.fn(async () => Exit.succeed(undefined));
  },
}));

vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({
    shell: { openExternal: mocks.openExternal },
    dialogs: { confirm: vi.fn(async () => true) },
  }),
}));

vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({
    environment: {
      environmentId,
      connection: { phase: "connected" },
    },
  }),
  useOptionalSettingsScope: () => null,
}));

vi.mock("../muse/MuseTokenSettings", () => ({
  MuseTokenSettings: () => null,
}));

vi.mock("../t4/WebsiteAccessSettingsSection", () => ({
  WebsiteAccessSettingsSection: () => null,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useLocation: (options?: {
    readonly select?: (location: {
      readonly hash: string;
      readonly state: Record<string, unknown>;
    }) => unknown;
  }) => {
    const location = { hash: "", state: {} };
    return options?.select ? options.select(location) : location;
  },
  useNavigate: () => vi.fn(),
}));

import { ConnectorsSettingsPanel } from "./ConnectorsSettings";

const makeMcpConnector = (
  id: string,
  name: string,
  url: string,
  health: Connector["health"] = { _tag: "ok" },
): Connector => ({
  id: ConnectorId.make(id),
  name,
  source: { _tag: "mcp", url, auth: { _tag: "oauth" } },
  createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
  tools: [],
  health,
});

function resetMocks(connectors: ReadonlyArray<Connector> = []) {
  mocks.connectors = connectors;
  mocks.openExternal.mockClear();
  mocks.startGoogleSignIn.mockReset();
  mocks.startOAuthSignIn.mockReset();
  mocks.waitForSignIn.mockReset();
}

describe("ConnectorsSettingsPanel quick connect", () => {
  it("renders quick-connect services and starts OAuth sign-in on click", async () => {
    resetMocks();
    mocks.startOAuthSignIn.mockResolvedValue(
      Exit.succeed({
        authUrl: "https://mcp.linear.app/authorize?state=abc",
        state: "abc",
      }),
    );
    mocks.waitForSignIn.mockImplementation(() => new Promise(() => undefined));

    await using _screen = await render(<ConnectorsSettingsPanel />);

    await expect.element(page.getByRole("heading", { name: "Quick connect" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Connect Google" })).toBeVisible();
    await expect.element(page.getByText("Issues, projects, and cycles")).toBeVisible();
    await expect.element(page.getByText("Pages, databases, and docs")).toBeVisible();

    const linearRow = page
      .getByText("Issues, projects, and cycles")
      .element()
      .closest('[data-slot="settings-row"]')!;
    const connectButton = linearRow.querySelector("button")!;
    await userEvent.click(connectButton);

    expect(mocks.startOAuthSignIn).toHaveBeenCalledWith({
      environmentId,
      input: {
        name: "Linear",
        url: "https://mcp.linear.app/mcp",
        httpBaseUrl: "http://127.0.0.1:3773",
      },
    });
    expect(mocks.openExternal).toHaveBeenCalledWith("https://mcp.linear.app/authorize?state=abc");
    await expect
      .element(page.getByText("Finish signing in to Linear in the tab that opened."))
      .toBeVisible();
  });

  it("marks healthy presets as Connected and errored presets with Reconnect", async () => {
    resetMocks([
      makeMcpConnector("linear-1111", "Linear", "https://mcp.linear.app/mcp/"),
      makeMcpConnector("notion-2222", "Notion", "https://mcp.notion.com/mcp", {
        _tag: "error",
        message: "Notion signed T4 out.",
      }),
    ]);

    await using _screen = await render(<ConnectorsSettingsPanel />);

    const linearQuickRow = page
      .getByText("Issues, projects, and cycles")
      .element()
      .closest('[data-slot="settings-row"]')!;
    expect(linearQuickRow.textContent).toContain("Connected");
    expect(linearQuickRow.querySelector("button")).toBeNull();

    const notionQuickRow = page
      .getByText("Pages, databases, and docs")
      .element()
      .closest('[data-slot="settings-row"]')!;
    expect(notionQuickRow.textContent).toContain("Not working");
    expect(notionQuickRow.querySelector("button")?.textContent).toBe("Reconnect");
  });
});
