import {
  AuthFilesystemReadScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  browseEntries: new Map<
    string,
    {
      parentPath: string;
      entries: Array<{ name: string; fullPath: string }>;
      repositoryRoot?: string;
    }
  >(),
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress: () => void;
    accessibilityLabel?: string;
  }) => (
    <button disabled={disabled} onClick={onPress} aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
}));
vi.mock("../../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => null,
}));
vi.mock("../../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({ value, accessibilityLabel }: { value: string; accessibilityLabel: string }) => (
    <input aria-label={accessibilityLabel} value={value} readOnly />
  ),
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../../components/ui/Notice", () => ({
  Notice: ({ message }: { message: string }) => <div role="status">{message}</div>,
}));
vi.mock("../../../components/ui/Sheet", () => ({
  Sheet: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../../components/ui/SheetScrollView", () => ({
  SheetScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../../state/filesystem", () => ({
  filesystemEnvironment: {
    browse: (req: { environmentId: string; input: { partialPath: string } }) =>
      `${req.environmentId}:${req.input.partialPath}`,
  },
}));
vi.mock("../../../state/presentation", () => ({
  useEnvironmentConnection: () => ({ isReady: true, connection: { phase: "connected" } }),
}));
vi.mock("../../../state/queries", () => ({
  useDebouncedValue: <A,>(value: A) => value,
}));
vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: (target: unknown) => {
    if (target === "session") {
      return {
        data: {
          authenticated: true,
          permissions: [AuthFilesystemReadScope, AuthSettingsWriteScope],
        },
        error: null,
        isPending: false,
      };
    }
    if (typeof target === "string") {
      return {
        data: state.browseEntries.get(target) ?? { parentPath: "/home/dev", entries: [] },
        failure: null,
        error: null,
        isPending: false,
      };
    }
    return { data: null, failure: null, error: null, isPending: false };
  },
}));
vi.mock("../../../state/session", () => ({
  environmentSession: { sessionStateAtom: () => "session" },
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("../../../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: () => vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./SettingsSection", () => ({
  SettingsSection: ({ children, footer }: { children: ReactNode; footer?: string }) => (
    <section>
      {children}
      {footer ? <p>{footer}</p> : null}
    </section>
  ),
}));

import type { SettingsTarget } from "../settings-environment-filter";
import { HostFolderBrowserSheet } from "./HostFolderBrowserSheet";

const hostA = EnvironmentId.make("host-a");
const hostB = EnvironmentId.make("host-b");

function makeTarget(
  environmentId: EnvironmentId,
  label: string,
  lockedSettings: readonly string[] = [],
): SettingsTarget {
  return {
    environmentId,
    label,
    connection: { phase: "connected" },
    serverConfig: {
      newProjectsRoot: "/home/dev/.agentvela/projects",
      homeDirectory: "/home/dev",
      settings: { ...DEFAULT_SERVER_SETTINGS },
      ...(lockedSettings.length > 0
        ? { managedPolicy: { organization: "Acme", lockedSettings } }
        : {}),
      environment: {
        platform: { os: "linux", machine: "server" },
        capabilities: { newProjectsDirectory: true },
      },
    },
  } as unknown as SettingsTarget;
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  state.browseEntries.clear();
});

afterEach(() => {
  act(() => root.unmount());
});

describe("HostFolderBrowserSheet", () => {
  it("switches hosts, saves only to the chosen host, and stays open when saving fails", async () => {
    state.browseEntries.set(`${hostB}:~/`, {
      parentPath: "/Users/dev",
      entries: [{ name: "repos", fullPath: "/Users/dev/repos" }],
    });
    const onSaveHost = vi
      .fn<(environmentId: EnvironmentId, patch: ServerSettingsPatch) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const onClose = vi.fn();

    act(() =>
      root.render(
        <HostFolderBrowserSheet
          settingKey="newProjectsDirectory"
          environments={[makeTarget(hostA, "Host A"), makeTarget(hostB, "Host B")]}
          onSaveHost={onSaveHost}
          onClose={onClose}
        />,
      ),
    );

    const pickHostB = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent === "Host B",
    )!;
    act(() => pickHostB.click());

    const reposFolder = container.querySelector<HTMLButtonElement>('button[aria-label="repos"]')!;
    await act(async () => reposFolder.click());

    const saveBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent === "Use ~/repos",
    )!;
    await act(async () => saveBtn.click());
    expect(onSaveHost).toHaveBeenCalledWith(hostB, { newProjectsDirectory: "~/repos" });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => saveBtn.click());
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("disables saving when the selected host locks the setting by managedPolicy", () => {
    act(() =>
      root.render(
        <HostFolderBrowserSheet
          settingKey="newProjectsDirectory"
          environments={[makeTarget(hostA, "Managed Host", ["newProjectsDirectory"])]}
          onSaveHost={vi.fn()}
          onClose={vi.fn()}
        />,
      ),
    );
    expect(container.textContent).toContain("Managed by Acme.");
    const saveBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent === "Use ~",
    )!;
    expect(saveBtn.disabled).toBe(true);
  });
});
