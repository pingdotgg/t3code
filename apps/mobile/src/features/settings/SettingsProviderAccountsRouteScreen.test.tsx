import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as NodeModule from "node:module";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import type { ReactNode } from "react";
import { act, StrictMode, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { mutate, confirm, alert, Children, harness } = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    harness: {
      providers: new Map(),
      targets: [] as { environmentId: string }[],
      menu: [] as { id: string; selected: boolean; onPress: () => void }[],
      prevent: false,
      callback: null as null | ((event: { data: { action: unknown } }) => void),
      guardBack: false,
      dispatch: vi.fn(),
      notify: () => {
        for (const listener of listeners) listener();
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    mutate: vi.fn(),
    confirm: vi.fn(),
    alert: vi.fn(),
    Children: ({ children }: { children?: ReactNode }) => children,
  };
});

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ActivityIndicator: () => null,
  Linking: { openURL: vi.fn() },
  View: ({
    children,
    accessible,
    accessibilityActions,
    onAccessibilityAction,
  }: {
    children?: ReactNode;
    accessible?: boolean;
    accessibilityActions?: ReadonlyArray<{ name: string; label: string }>;
    onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
  }) =>
    accessible && accessibilityActions?.length ? (
      <>
        {children}
        {accessibilityActions.map((action) => (
          <button
            key={action.name}
            aria-label={action.label}
            onClick={() => onAccessibilityAction?.({ nativeEvent: { actionName: action.name } })}
          />
        ))}
      </>
    ) : (
      children
    ),
  ScrollView: Children,
  useWindowDimensions: () => ({ width: 390, fontScale: 1 }),
  Switch: () => null,
  Pressable: ({
    children,
    accessibilityLabel,
    accessibilityActions,
    onAccessibilityAction,
    disabled,
    onPress,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityActions?: ReadonlyArray<{ name: string; label: string }>;
    onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <>
      <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
        {children}
      </button>
      {accessibilityActions?.map((action) => (
        <button
          key={action.name}
          aria-label={action.label}
          onClick={() => onAccessibilityAction?.({ nativeEvent: { actionName: action.name } })}
        />
      ))}
    </>
  ),
  TextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onInput={(event) => onChangeText(event.currentTarget.value)}
      readOnly
    />
  ),
}));
vi.mock("expo-haptics", () => ({
  impactAsync: vi.fn(),
  ImpactFeedbackStyle: { Medium: "medium" },
}));
vi.mock("react-native-gesture-handler", () => {
  const builder = () => {
    const gesture: object = new Proxy(
      {},
      {
        get: () => () => gesture,
      },
    );
    return gesture;
  };
  return {
    Gesture: { Pan: builder },
    GestureDetector: ({ children }: { children?: ReactNode }) => children,
  };
});
vi.mock("react-native-reanimated", () => ({
  default: { View: Children },
  useAnimatedStyle: () => ({}),
  useSharedValue: (initial: number) => ({ value: initial, get: () => initial, set: () => {} }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => (atom === "providers" ? harness.providers : true),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({
    children,
    onClose,
    onRequestClose,
  }: {
    children: ReactNode;
    onClose: () => void;
    onRequestClose?: (close: () => void) => void;
  }) => (
    <div>
      <button aria-label="Request sheet close" onClick={() => onRequestClose?.(onClose)} />
      {children}
    </div>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ confirm, alert }));
vi.mock("../../components/ui/KeyboardSheetBody", () => ({ KeyboardSheetBody: Children }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    accessibilityRole,
  }: {
    children?: ReactNode;
    accessibilityRole?: "alert";
  }) => <span role={accessibilityRole}>{children}</span>,
}));
vi.mock("../../components/ui/ControlPill", () => ({
  ControlPill: ({
    label,
    accessibilityLabel,
    disabled,
    onPress,
  }: {
    label?: string;
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button aria-label={accessibilityLabel ?? label} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/ListRow", () => ({
  ListRow: ({
    label,
    onPress,
    disabled,
    accessibilityActions,
    onAccessibilityAction,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
    accessibilityActions?: ReadonlyArray<{ name: string; label: string }>;
    onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
  }) => (
    <>
      <button disabled={disabled} onClick={onPress}>
        {label}
      </button>
      {accessibilityActions?.map((action) => (
        <button
          key={action.name}
          aria-label={action.label}
          onClick={() => onAccessibilityAction?.({ nativeEvent: { actionName: action.name } })}
        />
      ))}
    </>
  ),
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({
    children,
    actions,
    onPressAction,
  }: {
    children?: ReactNode;
    actions: ReadonlyArray<{ id: string; title: string }>;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) => (
    <div>
      {children}
      {actions.map((action) => (
        <button
          key={action.id}
          aria-label={`Select ${action.id}`}
          onClick={() => onPressAction({ nativeEvent: { event: action.id } })}
        >
          {action.title}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../lib/useUiTranslation", () => ({
  useUiTranslation: () => (message: string, values?: Record<string, string>) =>
    message.replace(/\{(\w+)\}/gu, (match, key: string) => values?.[key] ?? match),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    updateSettings: { permissionAtom: () => null },
    mutateProviderInstance: { permissionAtom: () => null },
    refreshProviders: { permissionAtom: () => null },
    validateProviderEndpoint: { permissionAtom: () => null },
  },
}));
vi.mock("../../state/use-atom-command", async () => {
  const { serverEnvironment } = await import("../../state/server");
  return {
    useAtomCommand: (command: unknown) =>
      command === serverEnvironment.refreshProviders ? vi.fn() : mutate,
  };
});

vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ dispatch: harness.dispatch }),
  usePreventRemove: (
    prevent: boolean,
    callback: (event: { data: { action: unknown } }) => void,
  ) => {
    harness.prevent = prevent;
    harness.callback = callback;
  },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { providersByEnvironmentAtom: "providers" },
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: () => new Set(harness.targets.map((x) => x.environmentId)),
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => null }));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    selectedTargets: useSyncExternalStore(harness.subscribe, () => harness.targets),
  }),
}));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({ items: harness.menu }),
}));
vi.mock("./components/SettingsScreen", () => ({
  SettingsScreen: ({
    children,
    guardBack,
    menus,
  }: {
    children: ReactNode;
    guardBack: boolean;
    menus: { items: { id: string; onPress: () => void }[] }[];
  }) => {
    harness.guardBack = guardBack;
    return (
      <div>
        {menus[0]!.items.map((item) => (
          <button key={item.id} aria-label={item.id} onClick={item.onPress} />
        ))}
        {children}
      </div>
    );
  },
}));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({ children, title }: { children: ReactNode; title: string }) => (
    <section aria-label={title}>{children}</section>
  ),
}));
vi.mock("../../components/ui/SegmentedControl", () => ({
  SegmentedControl: ({
    selected,
    onSelect,
  }: {
    selected: string;
    onSelect: (value: string) => void;
  }) => (
    <div>
      <button aria-label="enabled" onClick={() => onSelect("enabled")}>
        {selected}
      </button>
      <button aria-label="disabled" onClick={() => onSelect("disabled")} />
    </div>
  ),
}));
vi.mock("./VirtualModelSections", () => ({ VirtualModelSections: () => null }));
vi.mock("./AddProviderConnection", () => ({ AddProviderConnection: () => null }));
vi.mock("./ClaudeAccounts", () => ({ ClaudeAccount: () => null }));
vi.mock("./ClaudeInstallationControls", () => ({ ClaudeInstallationControls: () => null }));
vi.mock("../home/thread-swipe-actions", () => ({
  ThreadSwipeable: ({
    children,
    primaryAction,
    middleAction,
    secondaryAction,
  }: {
    children: () => ReactNode;
    primaryAction: { accessibilityLabel: string; onPress: () => void };
    middleAction?: { accessibilityLabel: string; onPress: () => void };
    secondaryAction: { accessibilityLabel: string; onPress: () => void };
  }) => (
    <div>
      {children()}
      {[primaryAction, middleAction, secondaryAction]
        .filter((item) => item != null)
        .map((item) => (
          <button
            key={item.accessibilityLabel}
            aria-label={item.accessibilityLabel}
            onClick={item.onPress}
          />
        ))}
    </div>
  ),
}));

import { SettingsProviderAccountsRouteScreen } from "./SettingsProviderAccountsRouteScreen";

it("guards the real provider page navigation, filter and segment until the draft is discarded", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  confirm.mockReset();
  harness.dispatch.mockReset();
  const id = ProviderInstanceId.make("api");
  const instance = {
    driver: ProviderDriverKind.make("codex"),
    displayName: "API",
    config: { connectionMode: "byok", customModels: ["one"] },
    environment: [
      { name: "T3_CODEX_BASE_URL", value: "https://example.com", sensitive: false },
      { name: "T3_CODEX_API_KEY", value: "key", sensitive: true },
    ],
  };
  const environment = {
    environmentId: EnvironmentId.make("local"),
    label: "Local",
    serverConfig: {
      managedPolicy: undefined,
      environment: { capabilities: { codexByok: true } },
      settings: { ...DEFAULT_SERVER_SETTINGS, providerInstances: { [id]: instance } },
    },
  };
  harness.targets = [environment];
  harness.providers = new Map([
    [
      environment.environmentId,
      [{ instanceId: id, driver: "codex", displayName: "API", enabled: true }],
    ],
  ]);
  const change = vi.fn();
  harness.menu = [
    { id: "all", selected: true, onPress: change },
    { id: "env:local", selected: true, onPress: change },
    { id: "project:one", selected: true, onPress: change },
  ];
  const container = document.createElement("div");
  const root = createRoot(container);
  const press = (label: string) =>
    act(() =>
      [...container.querySelectorAll("button")]
        .find((b) => b.getAttribute("aria-label") === label || b.textContent === label)!
        .click(),
    );
  try {
    const render = () =>
      root.render(
        <StrictMode>
          <SettingsProviderAccountsRouteScreen />
        </StrictMode>,
      );
    act(render);
    press("API");
    act(() => {
      const input = container.querySelector<HTMLInputElement>('input[aria-label="Display name"]')!;
      input.value = "Draft";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(harness.prevent).toBe(true);
    expect(harness.guardBack).toBe(true);
    press("all");
    press("project:one");
    press("enabled");
    expect(confirm).not.toHaveBeenCalled();
    press("env:local");
    expect(confirm).toHaveBeenCalledOnce();
    act(() => confirm.mock.lastCall![0].onCancel());
    expect(change).not.toHaveBeenCalled();
    press("disabled");
    expect(confirm).toHaveBeenCalledTimes(2);
    act(() => confirm.mock.lastCall![0].onCancel());
    const mobileRoot = NodeFS.existsSync("apps/mobile/package.json") ? "apps/mobile" : ".";
    const requireNative = NodeModule.createRequire(
      NodeFS.realpathSync(
        NodePath.join(mobileRoot, "node_modules/@react-navigation/native/package.json"),
      ),
    );
    const core = NodePath.dirname(requireNative.resolve("@react-navigation/core/package.json"));
    const { shouldPreventRemove } = await import(
      /* @vite-ignore */ NodeURL.pathToFileURL(
        NodePath.join(core, "lib/module/useOnPreventRemove.js"),
      ).href
    );
    const emitter = {
      emit: ({ data }: { data: { action: unknown } }) => {
        harness.callback!({ data });
        return { defaultPrevented: true };
      },
    };
    const routes = [{ key: "providers", name: "Providers" }];
    const dispatch = (action: unknown) => shouldPreventRemove(emitter, {}, routes, [], action);
    harness.dispatch.mockImplementation(dispatch);
    const action = { type: "GO_BACK" };
    act(() => expect(dispatch(action)).toBe(true));
    expect(harness.dispatch).not.toHaveBeenCalled();
    act(() => {
      confirm.mock.lastCall![0].onConfirm();
      confirm.mock.lastCall![0].onConfirm();
    });
    expect(harness.dispatch).toHaveBeenCalledOnce();
    expect(harness.dispatch.mock.results[0]!.value).toBe(false);
    expect(harness.prevent).toBe(false);
    expect(harness.guardBack).toBe(false);
    const fill = (value: string) =>
      act(() => {
        const input = container.querySelector<HTMLInputElement>(
          'input[aria-label="Display name"]',
        )!;
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    fill("Retry draft");
    let finish!: (value: unknown) => void;
    mutate.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    press("Save");
    confirm.mockClear();
    press("disabled");
    press("env:local");
    act(() => harness.callback!({ data: { action } }));
    expect(confirm).not.toHaveBeenCalled();
    expect(change).not.toHaveBeenCalled();
    expect(harness.dispatch).toHaveBeenCalledOnce();
    await act(async () => finish(AsyncResult.failure(Cause.fail(new Error("save failed")))));
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Display name"]')!.value,
    ).toBe("Retry draft");
    expect(harness.prevent).toBe(true);
    mutate.mockImplementation(({ input }) =>
      Promise.resolve({
        _tag: "Success",
        value: { providerInstances: { [id]: input.providerInstanceMutation.instance } },
      }),
    );
    await act(async () => {
      [...container.querySelectorAll("button")].find((b) => b.textContent === "Save")!.click();
    });
    expect(harness.prevent).toBe(false);
    expect(harness.guardBack).toBe(false);
    press("env:local");
    expect(change).toHaveBeenCalledOnce();

    const remote = {
      ...environment,
      environmentId: EnvironmentId.make("remote"),
      label: "Remote",
      serverConfig: {
        ...environment.serverConfig,
        settings: {
          ...environment.serverConfig.settings,
          providerInstances: { [id]: { ...instance, displayName: "Remote API" } },
        },
      },
    };
    harness.targets = [environment, remote];
    harness.providers.set(remote.environmentId, [
      { instanceId: id, driver: "codex", displayName: "Remote API", enabled: true },
    ]);
    act(render);
    fill("Local draft");
    confirm.mockClear();
    const remoteSection = () =>
      container.querySelector<HTMLElement>('section[aria-label="Remote"]')!;
    act(() =>
      remoteSection().querySelector<HTMLButtonElement>('button[aria-label="disabled"]')!.click(),
    );
    expect(confirm).not.toHaveBeenCalled();
    act(() =>
      remoteSection().querySelector<HTMLButtonElement>('button[aria-label="enabled"]')!.click(),
    );
    press("Remote API");
    act(() => {
      const input = remoteSection().querySelector<HTMLInputElement>(
        'input[aria-label="Display name"]',
      )!;
      input.value = "Remote draft";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const localSection = () => container.querySelector<HTMLElement>('section[aria-label="Local"]')!;
    act(() =>
      localSection().querySelector<HTMLButtonElement>('button[aria-label="disabled"]')!.click(),
    );
    expect(confirm).toHaveBeenCalledOnce();
    act(() => confirm.mock.lastCall![0].onConfirm());
    expect(
      remoteSection().querySelector<HTMLInputElement>('input[aria-label="Display name"]')!.value,
    ).toBe("Remote draft");
    act(() =>
      localSection().querySelector<HTMLButtonElement>('button[aria-label="enabled"]')!.click(),
    );
    act(() =>
      [...localSection().querySelectorAll("button")].find((b) => b.textContent === "API")!.click(),
    );
    fill("Local draft again");
    confirm.mockClear();
    press("env:local");
    expect(confirm).toHaveBeenCalledOnce();
    const latestLocal = {
      ...environment,
      serverConfig: {
        ...environment.serverConfig,
        settings: {
          ...environment.serverConfig.settings,
          providerInstances: { [id]: { ...instance, displayName: "External local" } },
        },
      },
    };
    const latestRemote = {
      ...remote,
      serverConfig: {
        ...remote.serverConfig,
        settings: {
          ...remote.serverConfig.settings,
          providerInstances: { [id]: { ...instance, displayName: "External remote" } },
        },
      },
    };
    harness.targets = [latestLocal, latestRemote];
    act(render);
    act(() => confirm.mock.lastCall![0].onConfirm());
    expect(change).toHaveBeenCalledTimes(2);
    expect(
      container
        .querySelector<HTMLElement>('section[aria-label="Local"]')!
        .querySelector<HTMLInputElement>('input[aria-label="Display name"]')!.value,
    ).toBe("External local");
    expect(
      remoteSection().querySelector<HTMLInputElement>('input[aria-label="Display name"]')!.value,
    ).toBe("External remote");
    expect(harness.prevent).toBe(false);

    const secondId = ProviderInstanceId.make("second");
    const sameEnvironment = {
      ...environment,
      serverConfig: {
        ...environment.serverConfig,
        settings: {
          ...environment.serverConfig.settings,
          providerInstances: {
            [id]: instance,
            [secondId]: { ...instance, displayName: "Second API" },
          },
        },
      },
    };
    harness.targets = [sameEnvironment];
    harness.providers.set(environment.environmentId, [
      { instanceId: id, driver: "codex", displayName: "API", enabled: true },
      { instanceId: secondId, driver: "codex", displayName: "Second API", enabled: true },
    ]);
    act(render);
    fill("Instance draft");
    confirm.mockClear();
    alert.mockClear();
    press("Disable: Second API");
    expect(confirm).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledOnce();
    expect(harness.prevent).toBe(true);
    press("Disable: API");
    expect(confirm).toHaveBeenCalledOnce();
    expect(alert).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
  }
});

it("orders providers by providerInstanceOrder, aligns default driver order, and handles capability/rapid/tab states", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const pendingResolvers: Array<(value: unknown) => void> = [];
  mutate.mockReset().mockImplementation(
    () =>
      new Promise((resolve) => {
        pendingResolvers.push(resolve);
      }),
  );
  const firstId = ProviderInstanceId.make("first");
  const secondId = ProviderInstanceId.make("second");
  const claudeByokId = ProviderInstanceId.make("claude_byok");
  const byokInstance = {
    driver: ProviderDriverKind.make("codex"),
    config: { connectionMode: "byok", customModels: ["one"] },
    environment: [
      { name: "T3_CODEX_BASE_URL", value: "https://example.com", sensitive: false },
      { name: "T3_CODEX_API_KEY", value: "key", sensitive: true },
    ],
  };
  const claudeByokInstance = {
    driver: ProviderDriverKind.make("claudeAgent"),
    config: { customModelsOnly: true, homePath: "~/.claude-t3/claude_byok" },
    environment: [
      { name: "ANTHROPIC_BASE_URL", value: "https://example.com", sensitive: false },
      { name: "ANTHROPIC_API_KEY", value: "key", sensitive: true },
    ],
  };
  const makeEnvironment = (
    order: readonly ProviderInstanceId[],
    capabilities: { codexByok?: boolean; providerInstanceOrder?: boolean } = {
      codexByok: true,
      providerInstanceOrder: true,
    },
  ) => ({
    environmentId: EnvironmentId.make("local"),
    label: "Local",
    serverConfig: {
      managedPolicy: undefined,
      environment: { capabilities },
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstanceOrder: [...order],
        providerInstances: {
          [claudeByokId]: { ...claudeByokInstance, displayName: "Claude API" },
          [firstId]: { ...byokInstance, displayName: "First API" },
          [secondId]: { ...byokInstance, displayName: "Second API" },
        },
      },
    },
  });

  // Without providerInstanceOrder capability, default driver order matches Desktop (Codex before Claude) and reordering is disabled.
  harness.targets = [makeEnvironment([], { codexByok: true })];
  harness.providers = new Map([
    [
      EnvironmentId.make("local"),
      [
        {
          instanceId: claudeByokId,
          driver: "claudeAgent",
          displayName: "Claude API",
          enabled: true,
        },
        { instanceId: firstId, driver: "codex", displayName: "First API", enabled: true },
        { instanceId: secondId, driver: "codex", displayName: "Second API", enabled: true },
      ],
    ],
  ]);
  harness.menu = [];
  const container = document.createElement("div");
  const root = createRoot(container);
  const visibleLabels = () =>
    [...container.querySelectorAll("button")]
      .map((b) => b.textContent)
      .filter((text) => text === "First API" || text === "Second API" || text === "Claude API");
  try {
    act(() => root.render(<SettingsProviderAccountsRouteScreen />));
    expect(visibleLabels()).toEqual(["First API", "Second API", "Claude API"]);
    expect(container.querySelector('button[aria-label^="Move "]')).toBeNull();
    expect(container.textContent).toContain("Swipe left for provider actions.");

    // Enable capability and persisted order.
    harness.targets = [makeEnvironment([secondId, firstId, claudeByokId])];
    act(() => harness.notify());
    expect(visibleLabels()).toEqual(["Second API", "First API", "Claude API"]);
    expect(container.textContent).toContain(
      "Swipe left for actions. Long-press and drag to reorder.",
    );

    // Expanding a row clears when switching tabs so stale expanded IDs cannot block reorder later.
    act(() => {
      [...container.querySelectorAll("button")].find((b) => b.textContent === "First API")!.click();
    });
    expect(container.querySelector('button[aria-label="Move First API up"]')).toBeNull();
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="disabled"]')!.click();
    });
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="enabled"]')!.click();
    });
    expect(container.querySelector('button[aria-label="Move First API up"]')).not.toBeNull();

    // Rapid back-to-back moves: first response finishing must not clobber the second move's optimistic order.
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Move First API up"]')!.click();
    });
    expect(visibleLabels()).toEqual(["First API", "Second API", "Claude API"]);
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Move Claude API up"]')!
        .click();
    });
    expect(visibleLabels()).toEqual(["First API", "Claude API", "Second API"]);
    expect(mutate).toHaveBeenNthCalledWith(1, {
      environmentId: EnvironmentId.make("local"),
      input: { patch: { providerInstanceOrder: [firstId, secondId, claudeByokId] } },
    });
    expect(mutate).toHaveBeenNthCalledWith(2, {
      environmentId: EnvironmentId.make("local"),
      input: { patch: { providerInstanceOrder: [firstId, claudeByokId, secondId] } },
    });

    await act(async () => {
      pendingResolvers[0]!({ _tag: "Success", value: DEFAULT_SERVER_SETTINGS });
    });
    expect(visibleLabels()).toEqual(["First API", "Claude API", "Second API"]);

    harness.targets = [makeEnvironment([firstId, claudeByokId, secondId])];
    act(() => harness.notify());
    await act(async () => {
      pendingResolvers[1]!({ _tag: "Success", value: DEFAULT_SERVER_SETTINGS });
    });
    expect(visibleLabels()).toEqual(["First API", "Claude API", "Second API"]);

    // Failure rolls back optimistic order and surfaces an alert.
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Move Second API up"]')!
        .click();
    });
    expect(visibleLabels()).toEqual(["First API", "Second API", "Claude API"]);
    await act(async () => {
      pendingResolvers[2]!(AsyncResult.failure(Cause.fail(new Error("order save failed"))));
    });
    expect(visibleLabels()).toEqual(["First API", "Claude API", "Second API"]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("order save failed");
  } finally {
    act(() => root.unmount());
  }
});

it("keeps optimistic provider order across RPC success before server push, rapid drag-back, and rollback on failure", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const pendingResolvers: Array<(value: unknown) => void> = [];
  mutate.mockReset().mockImplementation(
    () =>
      new Promise((resolve) => {
        pendingResolvers.push(resolve);
      }),
  );
  const firstId = ProviderInstanceId.make("first");
  const secondId = ProviderInstanceId.make("second");
  const claudeByokId = ProviderInstanceId.make("claude_byok");
  const byokInstance = {
    driver: ProviderDriverKind.make("codex"),
    config: { connectionMode: "byok", customModels: ["one"] },
    environment: [
      { name: "T3_CODEX_BASE_URL", value: "https://example.com", sensitive: false },
      { name: "T3_CODEX_API_KEY", value: "key", sensitive: true },
    ],
  };
  const claudeByokInstance = {
    driver: ProviderDriverKind.make("claudeAgent"),
    config: { customModelsOnly: true, homePath: "~/.claude-t3/claude_byok" },
    environment: [
      { name: "ANTHROPIC_BASE_URL", value: "https://example.com", sensitive: false },
      { name: "ANTHROPIC_API_KEY", value: "key", sensitive: true },
    ],
  };
  const makeEnvironment = (order: readonly ProviderInstanceId[]) => ({
    environmentId: EnvironmentId.make("local"),
    label: "Local",
    serverConfig: {
      managedPolicy: undefined,
      environment: { capabilities: { codexByok: true, providerInstanceOrder: true } },
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstanceOrder: [...order],
        providerInstances: {
          [claudeByokId]: { ...claudeByokInstance, displayName: "Claude API" },
          [firstId]: { ...byokInstance, displayName: "First API" },
          [secondId]: { ...byokInstance, displayName: "Second API" },
        },
      },
    },
  });

  harness.targets = [makeEnvironment([firstId, secondId, claudeByokId])];
  harness.providers = new Map([
    [
      EnvironmentId.make("local"),
      [
        {
          instanceId: claudeByokId,
          driver: "claudeAgent",
          displayName: "Claude API",
          enabled: true,
        },
        { instanceId: firstId, driver: "codex", displayName: "First API", enabled: true },
        { instanceId: secondId, driver: "codex", displayName: "Second API", enabled: true },
      ],
    ],
  ]);
  harness.menu = [];
  const container = document.createElement("div");
  const root = createRoot(container);
  const visibleLabels = () =>
    [...container.querySelectorAll("button")]
      .map((b) => b.textContent)
      .filter((text) => text === "First API" || text === "Second API" || text === "Claude API");

  try {
    act(() => root.render(<SettingsProviderAccountsRouteScreen />));
    expect(visibleLabels()).toEqual(["First API", "Second API", "Claude API"]);

    // 1. RPC resolves Success BEFORE serverConfig.settings.providerInstanceOrder updates: no snap-back.
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Move Second API up"]')!
        .click();
    });
    expect(visibleLabels()).toEqual(["Second API", "First API", "Claude API"]);
    await act(async () => {
      pendingResolvers[0]!({ _tag: "Success", value: DEFAULT_SERVER_SETTINGS });
    });
    expect(visibleLabels()).toEqual(["Second API", "First API", "Claude API"]);

    // Server push arrives later and keeps the same order.
    harness.targets = [makeEnvironment([secondId, firstId, claudeByokId])];
    act(() => harness.notify());
    expect(visibleLabels()).toEqual(["Second API", "First API", "Claude API"]);

    // 2. Rapid drag A->B then B->A while req 1 is in flight: intermediate push(B) does not flash B.
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Move First API up"]')!.click();
    });
    expect(visibleLabels()).toEqual(["First API", "Second API", "Claude API"]);
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Move Second API up"]')!
        .click();
    });
    expect(visibleLabels()).toEqual(["Second API", "First API", "Claude API"]);

    harness.targets = [makeEnvironment([firstId, secondId, claudeByokId])];
    act(() => harness.notify());
    expect(visibleLabels()).toEqual(["Second API", "First API", "Claude API"]);

    await act(async () => {
      pendingResolvers[1]!({ _tag: "Success", value: DEFAULT_SERVER_SETTINGS });
      pendingResolvers[2]!({ _tag: "Success", value: DEFAULT_SERVER_SETTINGS });
    });
    expect(visibleLabels()).toEqual(["Second API", "First API", "Claude API"]);

    harness.targets = [makeEnvironment([secondId, firstId, claudeByokId])];
    act(() => harness.notify());
    expect(visibleLabels()).toEqual(["Second API", "First API", "Claude API"]);

    // 3. Failure rolls back optimistic order to server order and shows error alert.
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Move First API up"]')!.click();
    });
    expect(visibleLabels()).toEqual(["First API", "Second API", "Claude API"]);
    await act(async () => {
      pendingResolvers[3]!(AsyncResult.failure(Cause.fail(new Error("save failed"))));
    });
    expect(visibleLabels()).toEqual(["Second API", "First API", "Claude API"]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("save failed");
  } finally {
    act(() => root.unmount());
  }
});
