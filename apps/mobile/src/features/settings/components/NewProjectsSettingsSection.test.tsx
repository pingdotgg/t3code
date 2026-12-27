import {
  AuthFilesystemReadScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type InputProps = {
  accessibilityLabel: string;
  value: string;
  placeholder: string;
  onChangeText: (text: string) => void;
  onEndEditing: () => void;
};

const state = vi.hoisted(() => ({
  inputs: new Map<string, InputProps>(),
  readableIds: new Set<string>(),
  gitCheckResult: {
    _tag: "Success" as const,
    value: { parentPath: "/home/dev/codes", entries: [] },
  } as {
    _tag: "Success";
    value: { parentPath: string; entries: never[]; repositoryRoot?: string };
  },
  browserProps: null as null | {
    settingKey: string;
    onSaveHost: (environmentId: EnvironmentId, patch: ServerSettingsPatch) => Promise<void>;
    onClose: () => void;
  },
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

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => [
    {
      environmentId: "host-a",
      repositoryRoot: state.gitCheckResult.value.repositoryRoot ?? null,
      pathMissing: false,
    },
  ],
}));

vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  AppTextInput: (props: InputProps) => {
    state.inputs.set(props.accessibilityLabel, props);
    return null;
  },
}));

vi.mock("../../../components/ui/Notice", () => ({
  Notice: ({ message }: { message: string }) => <div role="status">{message}</div>,
}));

vi.mock("../../../state/filesystem", () => ({
  filesystemEnvironment: { browse: () => ({}) },
}));

vi.mock("../../../state/queries", () => ({
  useDebouncedValue: <A,>(value: A) => value,
}));

vi.mock("../../../state/session", () => ({
  useEnvironmentsWithScope: (
    envs: ReadonlyArray<{ readonly environmentId: string }>,
    scope: string,
  ) =>
    scope === AuthFilesystemReadScope
      ? state.readableIds
      : new Set(envs.map((env) => env.environmentId)),
}));

vi.mock("./SettingsSection", () => ({
  SettingsSection: ({ children, footer }: { children: ReactNode; footer?: string }) => (
    <div>
      {children}
      {footer ? <p>{footer}</p> : null}
    </div>
  ),
}));

vi.mock("./SettingsSwitchRow", () => ({
  SettingsSwitchRow: () => null,
}));

vi.mock("./HostFolderBrowserSheet", () => ({
  HostFolderBrowserSheet: (props: {
    settingKey: string;
    onSaveHost: (environmentId: EnvironmentId, patch: ServerSettingsPatch) => Promise<void>;
    onClose: () => void;
  }) => {
    state.browserProps = props;
    return <div data-testid="folder-browser-sheet" />;
  },
}));

import type { SettingsTarget } from "../settings-environment-filter";
import { NewProjectsSettingsSection } from "./NewProjectsSettingsSection";

const hostA = EnvironmentId.make("host-a");
const hostB = EnvironmentId.make("host-b");

function makeEnv(
  environmentId: EnvironmentId,
  label: string,
  newProjectsDirectory = "",
): SettingsTarget {
  return {
    environmentId,
    label,
    connection: { phase: "connected" },
    serverConfig: {
      newProjectsRoot: "/home/dev/.agentvela/projects",
      homeDirectory: "/home/dev",
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        newProjectsDirectory,
      },
      environment: {
        platform: { os: "linux", machine: "server" },
        capabilities: { newProjectsDirectory: true },
      },
    },
  } as unknown as SettingsTarget;
}

let root: Root;
let container: HTMLDivElement;
const onChangeScoped = vi.fn();
const onSaveSingleHost = vi.fn().mockResolvedValue(undefined);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  state.inputs.clear();
  state.readableIds = new Set([hostA, hostB]);
  state.gitCheckResult = { _tag: "Success", value: { parentPath: "/home/dev/codes", entries: [] } };
  state.browserProps = null;
  onChangeScoped.mockReset();
  onSaveSingleHost.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  act(() => root.unmount());
});

describe("NewProjectsSettingsSection (mobile)", () => {
  it("validates manual input, rejects bare relative paths, and resets to default", () => {
    act(() =>
      root.render(
        <NewProjectsSettingsSection
          environments={[makeEnv(hostA, "Host A", "/data/projects")]}
          newProjectsDirectory="/data/projects"
          addProjectBaseDirectory=""
          disabled={{ newProjectsDirectory: false, addProjectBaseDirectory: false }}
          managedReason={{ newProjectsDirectory: undefined, addProjectBaseDirectory: undefined }}
          projectSelected={false}
          onChangeScoped={onChangeScoped}
          onSaveSingleHost={onSaveSingleHost}
        />,
      ),
    );

    act(() => state.inputs.get("New projects directory")!.onChangeText("foo/bar"));
    act(() => state.inputs.get("New projects directory")!.onEndEditing());
    expect(container.textContent).toContain("Enter an absolute path or a path starting with ~.");
    expect(onChangeScoped).not.toHaveBeenCalled();

    act(() => state.inputs.get("New projects directory")!.onChangeText("~/codes/"));
    act(() => state.inputs.get("New projects directory")!.onEndEditing());
    expect(onChangeScoped).toHaveBeenCalledWith({ newProjectsDirectory: "~/codes" });

    const resetBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Reset New projects directory to default"]',
    )!;
    act(() => resetBtn.click());
    expect(onChangeScoped).toHaveBeenLastCalledWith({ newProjectsDirectory: "" });
  });

  it("opens single-host browser under multiple environments and surfaces nested Git warnings", async () => {
    state.gitCheckResult = {
      _tag: "Success",
      value: {
        parentPath: "/home/dev/existing-repo",
        entries: [],
        repositoryRoot: "/home/dev/existing-repo",
      },
    };
    act(() =>
      root.render(
        <NewProjectsSettingsSection
          environments={[
            makeEnv(hostA, "Host A", "/home/dev/existing-repo"),
            makeEnv(hostB, "Host B", ""),
          ]}
          newProjectsDirectory={null}
          addProjectBaseDirectory=""
          disabled={{ newProjectsDirectory: false, addProjectBaseDirectory: false }}
          managedReason={{ newProjectsDirectory: undefined, addProjectBaseDirectory: undefined }}
          projectSelected={false}
          onChangeScoped={onChangeScoped}
          onSaveSingleHost={onSaveSingleHost}
        />,
      ),
    );

    expect(container.textContent).toContain(
      "On Host A, this path is inside existing Git repository /home/dev/existing-repo.",
    );

    const browseBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Browse New projects directory"]',
    )!;
    act(() => browseBtn.click());
    expect(state.browserProps?.settingKey).toBe("newProjectsDirectory");

    await act(async () => {
      await state.browserProps!.onSaveHost(hostB, { newProjectsDirectory: "/Volumes/Work" });
    });
    expect(onSaveSingleHost).toHaveBeenCalledExactlyOnceWith(hostB, {
      newProjectsDirectory: "/Volumes/Work",
    });
    expect(onChangeScoped).not.toHaveBeenCalled();
  });
});
