import { EnvironmentId, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { SettingsTarget } from "./settings-environment-filter";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    availableTargets: [] as SettingsTarget[],
    selectedTargets: [] as SettingsTarget[],
    writeSettings: vi.fn(
      async (
        _targets: unknown,
        _writes: readonly {
          readonly environmentId: EnvironmentId;
          readonly patch: Record<string, unknown>;
        }[],
      ) => undefined,
    ),
    toggleEnvironment: vi.fn(),
    selectAll: vi.fn(),
  },
}));

const target = (environmentId: string, label: string, settings: object) =>
  ({
    environmentId,
    label,
    displayUrl: null,
    relayManaged: false,
    connection: { phase: "connected" },
    serverConfig: {
      settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
      environment: { label },
    },
  }) as unknown as SettingsTarget;

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("@legendapp/list/react-native", () => ({ LegendList: () => null }));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: vi.fn() }),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    defaultValue,
    editable,
    onChangeText,
    onEndEditing,
  }: {
    accessibilityLabel?: string;
    defaultValue?: string;
    editable?: boolean;
    onChangeText?: (value: string) => void;
    onEndEditing?: () => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      defaultValue={defaultValue}
      disabled={editable === false}
      onChange={(event) => onChangeText?.(event.currentTarget.value)}
      onBlur={() => onEndEditing?.()}
    />
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: ReactNode; onPress?: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: ({
    label,
    selected,
    onPress,
  }: {
    label: ReactNode;
    selected?: boolean;
    onPress?: () => void;
  }) => (
    <button data-row="choice" data-selected={String(selected)} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/ListRow", () => ({
  ListRow: ({
    label,
    description,
    onPress,
  }: {
    label: ReactNode;
    description?: ReactNode;
    onPress?: () => void;
  }) => (
    <button data-row="list" onClick={onPress}>
      {label}: {description}
    </button>
  ),
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/SelectionRow", () => ({
  SelectionRow: ({ title, onPress }: { title: ReactNode; onPress?: () => void }) => (
    <button onClick={onPress}>{title}</button>
  ),
}));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ title, children }: { title?: string; children?: ReactNode }) => (
    <div data-sheet-title={title}>{children}</div>
  ),
}));
vi.mock("../../lib/cn", () => ({ cn: (...values: unknown[]) => values.filter(Boolean).join(" ") }));
vi.mock("../../lib/modelOptions", () => ({ buildModelOptions: () => [] }));
vi.mock("../../native/NativeScrollViewMarker", () => ({ NativeScrollView: () => null }));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: (environmentId: string | null) =>
    environmentId === null ? null : { settings: {} },
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    mutateWechat: { permissionAtom: () => "mock" },
    ensureBot: { permissionAtom: () => "mock" },
  },
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: (targets: readonly SettingsTarget[]) =>
    new Set(targets.map((entry) => entry.environmentId)),
  readEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../bot/BotPetIcon", () => ({ BotPetIcon: () => null }));
vi.mock("./appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    themeVariables: { "--color-primary": "#000", "--color-icon": "#111" },
  }),
}));
vi.mock("./components/SettingsScreen", () => ({
  SettingsScreen: ({
    title,
    subtitle,
    menus,
    children,
  }: {
    title: string;
    subtitle?: string | null;
    menus?: ReadonlyArray<{
      readonly title: string;
      readonly icon: string;
      readonly items: ReadonlyArray<{
        readonly id: string;
        readonly title: string;
        readonly subtitle?: string;
        readonly selected?: boolean;
        readonly onPress: () => void;
      }>;
    }>;
    children?: ReactNode;
  }) => (
    <div>
      <div data-testid="settings-title">{title}</div>
      <div data-testid="settings-subtitle">{subtitle ?? ""}</div>
      <div data-testid="settings-menus">
        {(menus ?? []).map((menu) => (
          <div key={menu.title} data-menu-title={menu.title} data-menu-icon={menu.icon}>
            {menu.items.map((item) => (
              <button
                key={item.id}
                data-menu-item={item.id}
                data-menu-subtitle={item.subtitle}
                data-selected={String(item.selected)}
                onClick={item.onPress}
              >
                {item.title}
              </button>
            ))}
          </div>
        ))}
      </div>
      {children}
    </div>
  ),
}));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("./components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: ({
    label,
    value,
    disabled,
    onValueChange,
  }: {
    label: ReactNode;
    value?: boolean;
    disabled?: boolean;
    onValueChange?: (value: boolean) => void;
  }) => (
    <button
      data-row="switch"
      data-value={String(value)}
      data-disabled={String(disabled)}
      onClick={() => onValueChange?.(!value)}
    >
      {label}
    </button>
  ),
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    availableTargets: mocks.availableTargets,
    selectedTargets: mocks.selectedTargets,
    toggleEnvironment: mocks.toggleEnvironment,
    selectAll: mocks.selectAll,
  }),
}));
vi.mock("./useSettingsWriter", () => ({ useSettingsWriter: () => mocks.writeSettings }));

import { resolveBotSettingsTarget, SettingsBotRouteScreen } from "./SettingsBotRouteScreen";

const machineA = target("a", "Machine A", {
  botEnabled: true,
  botName: "Alpha",
  botModelSelection: { instanceId: "codex", model: "model-a" },
  botActivityWindow: "1h",
  botGlobalSupervision: true,
});
const machineB = target("b", "Machine B", {
  botEnabled: true,
  botName: "Beta",
  botActivityWindow: "24h",
  botGlobalSupervision: false,
});
const machineC = target("c", "Machine C", {
  botEnabled: false,
  botName: "Gamma",
});

const id = (value: string) => EnvironmentId.make(value);

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.availableTargets = [];
  mocks.selectedTargets = [];
  mocks.writeSettings.mockClear();
  mocks.toggleEnvironment.mockClear();
  mocks.selectAll.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
});

const renderScreen = (environmentId?: string) =>
  act(() =>
    root.render(
      <SettingsBotRouteScreen
        route={
          {
            key: "settings-bot",
            name: "SettingsBot",
            params: environmentId === undefined ? undefined : { environmentId: id(environmentId) },
          } as never
        }
      />,
    ),
  );

const text = (testId: string) =>
  (container.querySelector(`[data-testid="${testId}"]`)?.textContent ?? "").trim();
const menuButtons = () => [...container.querySelectorAll<HTMLButtonElement>("[data-menu-item]")];
const buttonByLabel = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent?.trim() === label,
  );
const iconButton = (label: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const nameInput = () =>
  container.querySelector<HTMLInputElement>('input[aria-label="Assistant name"]');
const listRowButton = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('[data-row="list"]')].find((button) =>
    button.textContent?.trim().startsWith(label),
  );
const sheetTitles = () =>
  [...container.querySelectorAll<HTMLElement>("[data-sheet-title]")].map(
    (element) => element.dataset.sheetTitle,
  );
const switchRow = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('[data-row="switch"]')].find(
    (button) => button.textContent?.trim() === label,
  );
const writes = () => mocks.writeSettings.mock.calls.map((call) => call[1]);
const typeInto = async (input: HTMLInputElement, value: string) =>
  act(async () => {
    // React tracks the last value it saw, so go through the native setter before dispatching.
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setValue?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("resolveBotSettingsTarget", () => {
  it("prefers a manual choice, then the route, then a single filter selection, then Bot-enabled", () => {
    const resolved = (input: {
      readonly selectedEnvironmentId?: EnvironmentId;
      readonly routeEnvironmentId?: EnvironmentId;
      readonly filterSelectedTargets?: readonly SettingsTarget[];
    }) =>
      resolveBotSettingsTarget({
        availableTargets: [machineA, machineB],
        filterSelectedTargets: input.filterSelectedTargets ?? [],
        selectedEnvironmentId: input.selectedEnvironmentId,
        routeEnvironmentId: input.routeEnvironmentId,
      })?.environmentId;

    expect(resolved({ selectedEnvironmentId: id("b"), routeEnvironmentId: id("a") })).toBe(id("b"));
    expect(resolved({ routeEnvironmentId: id("b") })).toBe(id("b"));
    expect(resolved({ filterSelectedTargets: [machineB] })).toBe(id("b"));
    expect(resolved({})).toBe(id("a"));
    expect(
      resolveBotSettingsTarget({
        availableTargets: [machineC],
        filterSelectedTargets: [],
        selectedEnvironmentId: undefined,
        routeEnvironmentId: undefined,
      })?.environmentId,
    ).toBe(id("c"));
    expect(
      resolveBotSettingsTarget({
        availableTargets: [],
        filterSelectedTargets: [],
        selectedEnvironmentId: id("a"),
        routeEnvironmentId: id("b"),
      }),
    ).toBeNull();
  });

  it("picks the first Bot-enabled environment over the first connected one", () => {
    expect(
      resolveBotSettingsTarget({
        availableTargets: [machineC, machineB],
        filterSelectedTargets: [],
        selectedEnvironmentId: undefined,
        routeEnvironmentId: undefined,
      })?.environmentId,
    ).toBe(id("b"));
  });

  it("keeps the environment the multi-select filter showed instead of the first connected one", () => {
    expect(
      resolveBotSettingsTarget({
        availableTargets: [machineA, machineB, machineC],
        filterSelectedTargets: [machineB, machineC],
        selectedEnvironmentId: undefined,
        routeEnvironmentId: undefined,
      })?.environmentId,
    ).toBe(id("b"));
  });
});

describe("SettingsBotRouteScreen", () => {
  it("shows only the routed environment's settings and never a mixed value", () => {
    mocks.availableTargets = [machineA, machineB];
    mocks.selectedTargets = [machineA, machineB];
    renderScreen("a");

    expect(text("settings-title")).toBe("Alpha");
    expect(text("settings-subtitle")).toBe("Machine A");
    expect(container.textContent).not.toContain("Mixed");
    expect(container.textContent).toContain("model-a");
    expect(container.textContent).toContain("Last hour");
    expect(
      [...container.querySelectorAll<HTMLButtonElement>('[data-row="choice"]')].map((row) => ({
        label: row.textContent?.trim(),
        selected: row.dataset.selected,
      })),
    ).toEqual([
      { label: "Supervise all active threads", selected: "true" },
      { label: "Only threads I @-mention", selected: "false" },
    ]);
  });

  it("shows a single-select environment menu and switches the page without touching the filter", () => {
    mocks.availableTargets = [machineA, machineB];
    mocks.selectedTargets = [machineA, machineB];
    renderScreen("a");

    const menu = container.querySelector("[data-menu-title]");
    expect(menu?.getAttribute("data-menu-title")).toBe("Environments");
    expect(menu?.getAttribute("data-menu-icon")).toBe("server.rack");
    expect(container.textContent).not.toContain("Projects");
    expect(
      menuButtons().map((button) => ({
        label: button.textContent?.trim(),
        subtitle: button.dataset.menuSubtitle,
        selected: button.dataset.selected,
      })),
    ).toEqual([
      { label: "Machine A", subtitle: "Alpha", selected: "true" },
      { label: "Machine B", subtitle: "Beta", selected: "false" },
    ]);

    act(() => buttonByLabel("Machine B")!.click());

    expect(text("settings-title")).toBe("Beta");
    expect(text("settings-subtitle")).toBe("Machine B");
    expect(buttonByLabel("Machine B")!.dataset.selected).toBe("true");
    expect(mocks.toggleEnvironment).not.toHaveBeenCalled();
    expect(mocks.selectAll).not.toHaveBeenCalled();
  });

  it("hides the environment switcher for a single connected environment", () => {
    mocks.availableTargets = [machineA];
    mocks.selectedTargets = [machineA];
    renderScreen("a");

    expect(menuButtons()).toEqual([]);
    expect(text("settings-title")).toBe("Alpha");
  });

  it("falls back to another environment when the routed one disconnects", () => {
    mocks.availableTargets = [machineA, machineB];
    mocks.selectedTargets = [machineA, machineB];
    renderScreen("a");
    expect(text("settings-title")).toBe("Alpha");

    mocks.availableTargets = [machineB];
    mocks.selectedTargets = [machineB];
    act(() =>
      root.render(
        <SettingsBotRouteScreen
          route={
            {
              key: "settings-bot",
              name: "SettingsBot",
              params: { environmentId: id("a") },
            } as never
          }
        />,
      ),
    );

    expect(text("settings-title")).toBe("Beta");
    expect(text("settings-subtitle")).toBe("Machine B");
  });

  it("closes Machine A's open sheets when it disconnects and keeps them closed on reconnect", () => {
    mocks.availableTargets = [machineA, machineB];
    mocks.selectedTargets = [machineA, machineB];
    renderScreen("a");

    act(() => listRowButton("Model")!.click());
    act(() => listRowButton("History window")!.click());
    expect(sheetTitles()).toEqual(["Model", "Subagent & background history"]);

    // Machine A disconnects: the page falls back to B, so the still-open sheets must not stay
    // mounted and silently retarget the next write onto B.
    mocks.availableTargets = [machineB];
    mocks.selectedTargets = [machineB];
    renderScreen("a");
    expect(text("settings-title")).toBe("Beta");
    expect(sheetTitles()).toEqual([]);

    // Machine A reconnects: a sheet the user saw close does not pop back open.
    mocks.availableTargets = [machineA, machineB];
    mocks.selectedTargets = [machineA, machineB];
    renderScreen("a");
    expect(text("settings-title")).toBe("Alpha");
    expect(sheetTitles()).toEqual([]);
  });

  it("shows an empty state when no environment is connected", () => {
    renderScreen();

    expect(container.textContent).toContain("Connect an environment first.");
    expect(menuButtons()).toEqual([]);
  });

  it("writes each change only to the environment on screen", async () => {
    mocks.availableTargets = [machineA, machineB];
    mocks.selectedTargets = [machineA, machineB];
    renderScreen("a");

    await act(async () => iconButton("Dog")!.click());
    expect(writes()).toEqual([[{ environmentId: id("a"), patch: { botIcon: "dog" } }]]);

    await act(async () => buttonByLabel("Machine B")!.click());
    await act(async () => iconButton("Fish")!.click());
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toEqual([{ environmentId: id("b"), patch: { botIcon: "fish" } }]);
  });

  it("queues a second change on the same environment without crossing machines", async () => {
    mocks.availableTargets = [machineA, machineB];
    mocks.selectedTargets = [machineA, machineB];
    let resolveFirst: () => void = () => {};
    mocks.writeSettings.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          resolveFirst = () => resolve(undefined);
        }),
    );
    renderScreen("a");

    const input = nameInput();
    expect(input).not.toBeNull();
    await typeInto(input!, "Renamed");

    await act(async () => iconButton("Dog")!.click());
    expect(writes()).toHaveLength(1);

    // Leaving while Machine A still writes saves the unfinished name edit onto Machine A. It has
    // to queue behind the first write instead of being lost or sent early.
    await act(async () => buttonByLabel("Machine B")!.click());
    expect(writes()).toHaveLength(1);

    // Machine B stays usable while Machine A's write is pending.
    await act(async () => iconButton("Fish")!.click());
    expect(writes()).toHaveLength(2);
    expect(writes()[1]!.map((write) => write.environmentId)).toEqual([id("b")]);

    await act(async () => resolveFirst());
    expect(writes()).toHaveLength(3);
    expect(writes()[2]).toEqual([{ environmentId: id("a"), patch: { botName: "Renamed" } }]);
  });

  it("shows the semantic stall inspection switch on by default", () => {
    mocks.availableTargets = [machineA];
    mocks.selectedTargets = [machineA];
    renderScreen("a");

    const row = [...container.querySelectorAll<HTMLElement>('[data-row="switch"]')].find(
      (candidate) => candidate.textContent?.trim() === "Semantic stall inspection",
    );
    expect(row?.dataset.value).toBe("true");
  });

  it("keeps the name field editable and rolls an unapplied toggle back to the server value", async () => {
    mocks.availableTargets = [machineA];
    mocks.selectedTargets = [machineA];
    let resolveWrite: () => void = () => {};
    mocks.writeSettings.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          resolveWrite = () => resolve(undefined);
        }),
    );
    renderScreen("a");

    const input = nameInput();
    expect(input?.disabled).toBe(false);

    await act(async () => switchRow("Automatically fix issues before reporting")!.click());

    expect(writes()).toEqual([[{ environmentId: id("a"), patch: { botAutoRemediate: false } }]]);
    // The in-flight write must not flip the name field to read-only (Android would jump the
    // ScrollView to it) and the switch must show its new value immediately.
    expect(nameInput()?.disabled).toBe(false);
    expect(switchRow("Automatically fix issues before reporting")?.dataset.value).toBe("false");

    await act(async () => resolveWrite());
    // The write settled but the server never adopted the value, so the switch rolls back instead
    // of staying stuck on an override that no longer has a pending write.
    expect(nameInput()?.disabled).toBe(false);
    expect(switchRow("Automatically fix issues before reporting")?.dataset.value).toBe("true");
  });

  it("keeps a rapid true -> false -> true toggle on true while the queued write finishes", async () => {
    mocks.availableTargets = [machineA];
    mocks.selectedTargets = [machineA];
    const resolvers: Array<() => void> = [];
    mocks.writeSettings.mockImplementation(
      () =>
        new Promise<undefined>((resolve) => {
          resolvers.push(() => resolve(undefined));
        }),
    );
    renderScreen("a");

    const toggle = () => switchRow("Automatically fix issues before reporting")!.click();
    await act(async () => toggle());
    expect(switchRow("Automatically fix issues before reporting")?.dataset.value).toBe("false");
    await act(async () => toggle());
    // The second patch is queued behind the first instead of starting a parallel write.
    expect(writes()).toHaveLength(1);
    expect(switchRow("Automatically fix issues before reporting")?.dataset.value).toBe("true");

    // Write 1 settles while write 2 starts: the override must not flicker back to false.
    await act(async () => resolvers[0]!());
    expect(writes()).toHaveLength(2);
    expect(switchRow("Automatically fix issues before reporting")?.dataset.value).toBe("true");

    await act(async () => resolvers[1]!());
    expect(switchRow("Automatically fix issues before reporting")?.dataset.value).toBe("true");
  });
});
