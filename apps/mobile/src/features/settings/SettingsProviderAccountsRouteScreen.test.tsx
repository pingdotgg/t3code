import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { SettingsProviderAccountsRouteScreen } from "./SettingsProviderAccountsRouteScreen";

const Children = vi.hoisted(
  () =>
    ({ children }: { children?: ReactNode }) =>
      children,
);
const account = vi.hoisted(() => ({ removed: false }));

vi.mock("react-native", () => ({
  Pressable: Children,
  ScrollView: Children,
  TextInput: () => null,
  View: Children,
  useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../lib/openExternalUrl", () => ({}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/ControlPill", () => ({ ControlPill: () => null }));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (_title: string, _message: string, buttons: { text: string; onPress?: () => void }[]) =>
    buttons.find((button) => button.text === "Remove")?.onPress?.(),
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({ label }: { label: string }) => <button>{label}</button>,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({
    actions,
    onPressAction,
  }: {
    actions: ReadonlyArray<{ id: string; title: string }>;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) =>
    actions.map(({ id, title }) => (
      <button key={id} onClick={() => onPressAction({ nativeEvent: { event: id } })}>
        {title}
      </button>
    )),
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => null,
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({ selectedTargets: [environment] }),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { providersByEnvironmentAtom: "providers" },
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (key: string) =>
    key === "providers"
      ? new Map([[environment.environmentId, account.removed ? [] : [provider]]])
      : true,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: () => new Set([environment.environmentId]),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: { phase: "idle" }, error: null }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    mutateProviderInstance: "mutateProviderInstance",
    providerAuthState: () => null,
    removeProviderAuthMethod: { permissionAtom: () => "permission" },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand:
    (command: string) =>
    async ({
      input,
    }: {
      input: { providerInstanceMutation: { operation: string; instanceId: string } };
    }) => {
      if (
        command === "mutateProviderInstance" &&
        input.providerInstanceMutation.operation === "remove" &&
        input.providerInstanceMutation.instanceId === provider.instanceId
      ) {
        account.removed = true;
      }
      return { _tag: "Success" };
    },
}));

const provider = {
  instanceId: ProviderInstanceId.make("claudeAgent-work"),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Work Claude",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", canLogout: true },
  setup: { canAuthenticate: true, canInstall: true },
  checkedAt: "2026-10-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
} satisfies ServerProvider;
const environment = {
  environmentId: EnvironmentId.make("host"),
  label: "Host",
  serverConfig: {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [provider.instanceId]: {
          driver: provider.driver,
          displayName: provider.displayName,
          config: { homePath: "/home/user/.claude-work" },
        },
      },
    },
  },
};

it("removes a custom Claude account with in-app sign-in from the list", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const screen = document.createElement("div");
  const root = createRoot(screen);
  account.removed = false;
  try {
    act(() => root.render(<SettingsProviderAccountsRouteScreen />));
    expect(screen.textContent).toContain("Work Claude");
    await act(async () => {
      Array.from(screen.querySelectorAll("button"))
        .find((button) => button.textContent === "Remove")
        ?.click();
    });
    act(() => root.render(<SettingsProviderAccountsRouteScreen />));
    expect(screen.textContent).not.toContain("Work Claude");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
// oxlint-disable-next-line t3code/no-dom-test-environment -- this screen needs a DOM to render its menu actions
// @vitest-environment jsdom
