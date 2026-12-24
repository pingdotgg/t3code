import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type SandboxEntry, type SandboxStatusResult } from "@t3tools/contracts/sandbox";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    navigate: vi.fn(),
    selectDetail: vi.fn(),
    alert: vi.fn(),
    openSandbox: vi.fn(),
    connectAll: vi.fn(),
    sleep: vi.fn(),
    remove: vi.fn(),
    savePreferences: vi.fn(),
    forget: vi.fn(),
    live: null as { environmentId: string; project: { id: string } } | null,
    host: null as {
      environmentId: string;
      label: string;
      displayLabel: string;
      displayUrl: string | null;
    } | null,
    controlPlaneUrl: "",
    defaultProfileOverride: null as string | null,
    status: { data: null as unknown, error: null as string | null, isPending: false },
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  TextInput: ({ value }: { value: string }) => <input value={value} readOnly />,

  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => <button onClick={onPress}>{accessibilityLabel ?? children}</button>,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: mocks.navigate }),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("../../components/ui/useControlTheme", () => ({ useControlTheme: () => ({ colors: {} }) }));
vi.mock("../../components/ui/ListSection", () => ({ ListSection: Children }));
vi.mock("../../components/ui/ListToggleRow", () => ({
  ListToggleRow: ({
    label,
    onValueChange,
    value,
  }: {
    label: string;
    value: boolean;
    onValueChange: (v: boolean) => void;
  }) => <button onClick={() => onValueChange(!value)}>{label}</button>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress: () => void;
    disabled: boolean;
  }) => (
    <button onClick={onPress} disabled={disabled}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/Dialog", () => ({ alert: mocks.alert }));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: (props: {
    title: string;
    detail: string;
    actionLabel?: string;
    onAction?: () => void;
  }) => (
    <section>
      {props.title}
      {props.detail}
      {props.actionLabel ? <button onClick={props.onAction}>{props.actionLabel}</button> : null}
    </section>
  ),
}));
vi.mock("../../components/ui/ListRow", () => ({
  ListRow: (props: { label: string; description?: string; onPress: () => void }) => (
    <button onClick={props.onPress}>
      {props.label} {props.description}
    </button>
  ),
}));
vi.mock("../../components/ui/ListRowLayout", () => ({
  ListRowLayout: (props: { label: string; description?: string; detail?: string }) => (
    <p>
      {props.label} {props.description} {props.detail}
    </p>
  ),
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({
    actions,
    onPressAction,
  }: {
    actions: readonly { id: string; title: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) =>
    actions.map(({ id, title }) => (
      <button key={id} onClick={() => onPressAction({ nativeEvent: { event: id } })}>
        {title}
      </button>
    )),
}));
vi.mock("../../components/ui/RefreshControl", () => ({ RefreshControl: () => null }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/SegmentedControl", () => ({
  SegmentedControl: ({
    options,
    onSelect,
  }: {
    options: readonly { value: string; label: string }[];
    onSelect: (value: string) => void;
  }) =>
    options.map(({ value, label }) => (
      <button key={value} onClick={() => onSelect(value)}>
        Show {label}
      </button>
    )),
}));
vi.mock("../../components/ui/useBarInset", () => ({ useSearchToolbarInset: () => 0 }));
vi.mock("../../connection/catalog", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentCatalog: { catalogValueAtom: Atom.make({ entries: new Map() }) } };
});
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: vi.fn() }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "request" }));
vi.mock("../../state/entities", () => ({ useThreadShells: () => [] }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ presentationById: new Map() }),
}));
vi.mock("../../state/preferences", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    sandboxNameScriptAtom: Atom.make("latin"),
    sandboxDisplayName: (name: string) => name,
    saveMobilePreferences: { run: mocks.savePreferences },
  };
});
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => mocks.status }));
vi.mock("../../state/sandbox", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return {
    connectAllSandboxes: mocks.connectAll,
    controlPlaneAccountAtom: Atom.make(
      AsyncResult.success({ url: "", signedIn: true, email: null, person: "ada" }),
    ),
    findLiveSandboxWorkspace: () => mocks.live,
    findSandboxEnvironmentId: () => null,
    forgetRemovedSandbox: mocks.forget,
    invalidateSandboxStatus: vi.fn(),
    openSandbox: mocks.openSandbox,
    sandboxOperationAtom: Atom.make(null),
    controlPlaneSignedInAtom: Atom.make(true),
    sandboxStatusAtom: () => ({}),
    sandboxHostCommands: {
      sleep: { run: mocks.sleep },
      remove: { run: mocks.remove },
    },
    sandboxEnvironment: {
      syncSessions: { run: vi.fn() },
    },
  };
});
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { run: unknown }) => command.run,
}));
vi.mock("../connection/ConnectionStatusDot", () => ({ ConnectionStatusDot: () => null }));
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => mocks.selectDetail,
}));
vi.mock("../settings/components/SettingsRow", () => ({
  SettingsRow: (props: { label: string; value?: string }) => (
    <p>
      {props.label}: {props.value}
    </p>
  ),
}));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: (props: {
    children: ReactNode;
    actions?: readonly { accessibilityLabel: string; disabled?: boolean; onPress: () => void }[];
    menus?: readonly {
      items: readonly { title?: string; disabled?: boolean; onPress?: () => void }[];
    }[];
  }) => (
    <main>
      {props.actions?.map((action) => (
        <button key={action.accessibilityLabel} disabled={action.disabled} onClick={action.onPress}>
          {action.accessibilityLabel}
        </button>
      ))}
      {props.menus?.flatMap((menu) =>
        menu.items.map((item) => (
          <button key={item.title} disabled={item.disabled} onClick={item.onPress}>
            {item.title}
          </button>
        )),
      )}
      {props.children}
    </main>
  ),
}));
vi.mock("../settings/components/SettingsSection", () => ({
  SettingsSection: (props: { title?: string; footer?: string; children: ReactNode }) => (
    <section>
      {props.title}
      {props.children}
      {props.footer}
    </section>
  ),
}));
vi.mock("./SandboxOperationCard", () => ({ SandboxOperationCard: () => null }));
vi.mock("./useSandboxHost", () => ({
  useSandboxHost: () => ({ host: mocks.host, candidates: mocks.host ? [mocks.host] : [] }),
  useSandboxPreferences: () => ({
    controlPlaneUrl: mocks.controlPlaneUrl,
    defaultProfile: mocks.defaultProfileOverride ?? "",
    defaultProfileOverride: mocks.defaultProfileOverride,
    hostEnvironmentId: undefined,
    sandboxEnvironments: {},
  }),
}));

import { CONTROL_PLANE_SANDBOX_HOST } from "../../state/sandbox-host";
import { SandboxLaunchForm } from "./SandboxLaunchForm";
import { SandboxesRouteScreen } from "./SandboxesRouteScreen";

const hostId = EnvironmentId.make("mac");

function sandbox(overrides: Partial<SandboxEntry> & Pick<SandboxEntry, "name">): SandboxEntry {
  return {
    profile: "team",
    status: "awake",
    since: null,
    owner: null,
    repo: null,
    branch: null,
    kind: null,
    sshHost: null,
    hasT3Plugin: true,
    hasSshPlugin: false,
    tags: { "created-by": "t3" },
    ...overrides,
  };
}

function status(overrides: Partial<SandboxStatusResult> = {}): SandboxStatusResult {
  return {
    available: true,
    sbxPath: "/usr/local/bin/sbx",
    defaultProfile: "team",
    profiles: [
      {
        name: "team",
        provider: "modal",
        sandboxCount: 2,
        plugins: [],
        isDefault: true,
        source: null,
        shared: true,
        hasT3Plugin: true,
        hasSshPlugin: false,
        hasTailscalePlugin: false,
      },
    ],
    sandboxes: [
      sandbox({ name: "api-fix", since: "2h", repo: "https://github.com/acme/api.git" }),
      sandbox({ name: "docs", status: "asleep" }),
    ],
    error: null,
    ...overrides,
  };
}

describe("SandboxesRouteScreen", () => {
  let root: Root;
  let container: HTMLElement;
  const registry = AtomRegistry.make();

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    mocks.live = null;
    mocks.host = {
      environmentId: hostId,
      label: "MacBook",
      displayLabel: "MacBook",
      displayUrl: null,
    };
    mocks.controlPlaneUrl = "";
    mocks.defaultProfileOverride = null;
    mocks.status = { data: status(), error: null, isPending: false };
    mocks.sleep.mockResolvedValue({ _tag: "Success", value: { ok: true, message: "" } });
    mocks.remove.mockResolvedValue({ _tag: "Success", value: { ok: true, message: "" } });
    mocks.savePreferences.mockResolvedValue({ _tag: "Success", value: undefined });
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(() => act(() => root.unmount()));

  const render = () =>
    act(async () =>
      root.render(
        <RegistryContext value={registry}>
          <SandboxesRouteScreen />
        </RegistryContext>,
      ),
    );
  const press = (label: string, index = 0) =>
    act(async () => {
      const buttons = [...container.querySelectorAll("button")].filter(
        (button) => button.textContent === label,
      );
      buttons[index]!.click();
    });

  it("reviews a profile before launching and keeps overrides scoped to that profile", async () => {
    const create = vi.fn().mockResolvedValue(undefined);
    const base = status().profiles[0]!;
    const profiles = [
      { ...base, defaultRepo: "https://github.com/team/api.git", plugins: ["codex", "start"] },
      { ...base, name: "empty", plugins: ["claude"] },
    ];
    await act(async () =>
      root.render(
        <RegistryContext value={registry}>
          <SandboxLaunchForm
            hostId={hostId}
            profiles={profiles}
            defaultProfile="team"
            projectRepo="team/fallback"
            sandboxes={[]}
            canCreate
            busy={false}
            pending={false}
            onCreate={create}
          />
        </RegistryContext>,
      ),
    );
    expect(container.textContent).toContain("team/api");
    expect(container.textContent).not.toContain("Repository to clone");
    expect(container.querySelector("input")?.value).toMatch(/^[a-z]+-[a-z]+$/);
    await press("Plugins");
    expect(container.textContent).toContain("Codex");
    await press("Wait for setup scripts");
    await press("Skip start command");
    expect(create).not.toHaveBeenCalled();
    await press("Create & open");
    expect(create).toHaveBeenCalledWith({
      mode: "new",
      profile: "team",
      nameSeed: "request",
      waitSetup: true,
      skipStart: true,
    });
    await press("empty");
    expect(container.textContent).not.toContain("Skip start command");
    await press("Create & open");
    expect(create).toHaveBeenLastCalledWith({
      mode: "new",
      profile: "empty",
      repo: "team/fallback",
      nameSeed: "request",
    });
  });

  it("asks for a host or control plane before anything else", async () => {
    mocks.host = null;
    await render();
    expect(container.textContent).toContain("Sandboxes unavailable");
    await press("Set control plane");
    expect(mocks.navigate).toHaveBeenCalledWith("SettingsSandboxControlPlane");
  });

  it("lists each sandbox with where it comes from and its state", async () => {
    await render();
    expect(container.textContent).toContain("api-fix");
    expect(container.textContent).toContain("team · acme/api");
    expect(container.textContent).toContain("Awake · 2h");
    expect(container.textContent).toContain("Sleeping sandboxes");
    expect(container.textContent).not.toContain("docs");
    expect(container.textContent).toContain("From sbxctl on MacBook.");
    expect(container.textContent).toContain("Profiles");
    expect(container.textContent).not.toContain("modal · 2 sandboxes");

    const toggleProfiles = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Profiles"),
    );
    await act(async () => toggleProfiles!.click());
    expect(container.textContent).toContain("modal · 2 sandboxes");

    const toggleSleeping = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Sleeping sandboxes"),
    );
    await act(async () => toggleSleeping!.click());
    expect(container.textContent).toContain("docs");
    expect(container.textContent).toContain("Asleep");
  });

  it("narrows the list to the chosen state", async () => {
    await render();
    await press("Show Asleep");
    expect(container.textContent).toContain("docs");
    expect(container.textContent).not.toContain("api-fix");
    expect(container.textContent).not.toContain("Sleeping sandboxes");
  });

  it("wakes a sleeping sandbox through the host, then opens a new thread in it", async () => {
    mocks.openSandbox.mockResolvedValue({
      environmentId: "sandbox-env",
      project: { id: "sandbox-project" },
      sandboxName: "docs",
    });
    await render();
    const toggleSleeping = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Sleeping sandboxes"),
    );
    await act(async () => toggleSleeping!.click());
    await press("Wake & open");
    expect(mocks.openSandbox).toHaveBeenCalledWith({
      hostEnvironmentId: hostId,
      rpcInput: { mode: "existing", name: "docs", profile: "team" },
    });
    expect(mocks.selectDetail).toHaveBeenCalledWith({
      name: "Thread",
      params: {
        draft: { requestId: "request", environmentId: "sandbox-env", projectId: "sandbox-project" },
      },
    });
  });

  it("opens a thread in a connected sandbox without waking it again", async () => {
    mocks.live = { environmentId: "sandbox-env", project: { id: "sandbox-project" } };
    await render();
    await press("Connect & open");
    expect(mocks.openSandbox).not.toHaveBeenCalled();
    expect(mocks.selectDetail).toHaveBeenCalledOnce();
  });

  it("offers sleep only for an awake sandbox and sends it to the host", async () => {
    await render();
    expect(
      [...container.querySelectorAll("button")].filter((b) => b.textContent === "Sleep"),
    ).toHaveLength(1);
    await press("Sleep");
    expect(mocks.sleep).toHaveBeenCalledWith({
      environmentId: hostId,
      input: { name: "api-fix", profile: "team" },
    });
  });

  it("removes a sandbox only after it is confirmed", async () => {
    await render();
    await press("Remove");
    expect(mocks.remove).not.toHaveBeenCalled();
    const buttons = mocks.alert.mock.calls[0]?.[2] as { text: string; onPress?: () => void }[];
    expect(buttons.map((button) => button.text)).toEqual(["Cancel", "Remove"]);
    await act(async () => buttons[1]!.onPress?.());
    expect(mocks.remove).toHaveBeenCalledWith({
      environmentId: hostId,
      input: { name: "api-fix", profile: "team", force: true },
    });
    expect(mocks.forget).toHaveBeenCalledWith(expect.objectContaining({ name: "api-fix" }));
  });

  it("opens the form for a new sandbox", async () => {
    await render();
    await press("New sandbox");
    expect(mocks.navigate).toHaveBeenCalledWith("SettingsSandboxNew");
  });

  it("connects every sandbox this device has no connection for", async () => {
    await render();
    await press("Wake & connect all (2)");
    expect(mocks.connectAll).toHaveBeenCalledWith({
      hostEnvironmentId: hostId,
      sandboxes: [
        expect.objectContaining({ name: "api-fix" }),
        expect.objectContaining({ name: "docs" }),
      ],
    });
  });

  it("shows unavailable state when sbxctl and control plane are absent", async () => {
    mocks.status = {
      data: status({ available: false, sandboxes: [], profiles: [] }),
      error: null,
      isPending: false,
    };
    await render();
    expect(container.textContent).toContain("Sandboxes unavailable");
    expect(container.textContent).toContain("Control plane: Not set");
    expect(
      [...container.querySelectorAll("button")].find((b) => b.textContent === "New sandbox")
        ?.disabled,
    ).toBe(true);
  });

  it("saves or resets the device default profile preference on a local sbxctl host", async () => {
    mocks.status = {
      data: status({
        defaultProfile: "team",
        profiles: [
          {
            name: "team",
            provider: "modal",
            sandboxCount: 2,
            plugins: [],
            isDefault: true,
            source: null,
            shared: true,
            hasT3Plugin: true,
            hasSshPlugin: false,
            hasTailscalePlugin: false,
          },
          {
            name: "gpu",
            provider: "exe",
            sandboxCount: 0,
            plugins: [],
            isDefault: false,
            source: null,
            shared: true,
            hasT3Plugin: true,
            hasSshPlugin: false,
            hasTailscalePlugin: false,
          },
        ],
      }),
      error: null,
      isPending: false,
    };
    await render();
    expect(container.textContent).not.toContain("Default profile");
    const toggleProfiles = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Profiles"),
    );
    await act(async () => toggleProfiles!.click());
    await press("gpu");
    expect(mocks.savePreferences).toHaveBeenCalledWith({ sandboxDefaultProfile: "gpu" });

    mocks.defaultProfileOverride = "gpu";
    await render();
    await press("Host default");
    expect(mocks.savePreferences).toHaveBeenCalledWith({ sandboxDefaultProfile: "" });
  });

  it("talks to the control plane itself when one is set", async () => {
    mocks.controlPlaneUrl = "https://sbx.example.com";
    mocks.host = {
      environmentId: CONTROL_PLANE_SANDBOX_HOST,
      label: "sbx.example.com",
      displayLabel: "sbx.example.com",
      displayUrl: "https://sbx.example.com",
    };
    await render();
    expect(container.textContent).toContain("This device talks to the control plane directly");
    expect(container.textContent).toContain(
      "From the control plane at https://sbx.example.com, asked directly from this device.",
    );
    expect(container.textContent).not.toContain("Sync shared sessions");
    await press("Sleep");
    expect(mocks.sleep).toHaveBeenCalledWith({
      environmentId: CONTROL_PLANE_SANDBOX_HOST,
      input: { name: "api-fix", profile: "team" },
    });
    const toggleSleeping = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Sleeping sandboxes"),
    );
    await act(async () => toggleSleeping!.click());
    await press("Wake & open");
    expect(mocks.openSandbox).toHaveBeenCalledWith({
      hostEnvironmentId: CONTROL_PLANE_SANDBOX_HOST,
      rpcInput: { mode: "existing", name: "docs", profile: "team" },
    });
  });

  it("saves or resets the device default profile preference in control-plane mode", async () => {
    mocks.controlPlaneUrl = "https://sbx.example.com";
    mocks.host = {
      environmentId: CONTROL_PLANE_SANDBOX_HOST,
      label: "sbx.example.com",
      displayLabel: "sbx.example.com",
      displayUrl: "https://sbx.example.com",
    };
    mocks.status = {
      data: status({
        defaultProfile: "team",
        profiles: [
          {
            name: "team",
            provider: "modal",
            sandboxCount: 2,
            plugins: [],
            isDefault: true,
            source: null,
            shared: true,
            hasT3Plugin: true,
            hasSshPlugin: false,
            hasTailscalePlugin: false,
          },
          {
            name: "gpu",
            provider: "exe",
            sandboxCount: 0,
            plugins: [],
            isDefault: false,
            source: null,
            shared: true,
            hasT3Plugin: true,
            hasSshPlugin: false,
            hasTailscalePlugin: false,
          },
        ],
      }),
      error: null,
      isPending: false,
    };
    await render();
    expect(container.textContent).not.toContain("Default profile");
    const toggleProfiles = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Profiles"),
    );
    await act(async () => toggleProfiles!.click());
    await press("gpu");
    expect(mocks.savePreferences).toHaveBeenCalledWith({ sandboxDefaultProfile: "gpu" });

    mocks.defaultProfileOverride = "gpu";
    await render();
    await press("Control plane default");
    expect(mocks.savePreferences).toHaveBeenCalledWith({ sandboxDefaultProfile: "" });
  });

  it("hides non-T3 sandboxes under a collapsed section and excludes them from Connect all", async () => {
    mocks.status = {
      data: status({
        sandboxes: [
          sandbox({ name: "t3-box", since: "2h" }),
          sandbox({ name: "teammate-box", tags: { owner: "alex" } }),
        ],
      }),
      error: null,
      isPending: false,
    };
    await render();
    expect(container.textContent).toContain("t3-box");
    expect(container.textContent).not.toContain("teammate-box");
    expect(container.textContent).toContain("Other sandboxes");

    await press("Connect all (1)");
    expect(mocks.connectAll).toHaveBeenCalledWith({
      hostEnvironmentId: hostId,
      sandboxes: [expect.objectContaining({ name: "t3-box" })],
    });

    const toggleButton = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Other sandboxes"),
    );
    await act(async () => toggleButton!.click());
    expect(container.textContent).toContain("teammate-box");
  });

  it("puts the signed-in user's sandboxes first, shows summary counts, and toggles sleeping sandboxes", async () => {
    mocks.status = {
      data: status({
        sandboxes: [
          sandbox({ name: "alex-awake", owner: "alex", status: "awake" }),
          sandbox({ name: "ada-awake", owner: "ada", status: "awake" }),
          sandbox({ name: "alex-asleep", owner: "alex", status: "asleep" }),
          sandbox({ name: "ada-asleep", owner: "ada", status: "asleep" }),
        ],
      }),
      error: null,
      isPending: false,
    };
    await render();

    const initialText = container.textContent ?? "";
    expect(initialText).toContain("Your sandboxes");
    expect(initialText).toContain("1 awake · 1 asleep");
    expect(initialText).toContain("All sandboxes");
    expect(initialText).toContain("2 awake · 4 total");
    expect(initialText.indexOf("ada-awake")).toBeLessThan(initialText.indexOf("alex-awake"));
    expect(initialText).toContain("ada (you)");
    expect(initialText).not.toContain("ada-asleep");
    expect(initialText).not.toContain("alex-asleep");

    const toggleSleeping = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Sleeping sandboxes"),
    );
    await act(async () => toggleSleeping!.click());
    const expandedText = container.textContent ?? "";
    expect(expandedText).toContain("ada-asleep");
    expect(expandedText).toContain("alex-asleep");
    expect(expandedText.indexOf("ada-asleep")).toBeLessThan(expandedText.indexOf("alex-asleep"));
  });
});
