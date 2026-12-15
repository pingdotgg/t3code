import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { act, type ReactNode, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const dispatch = vi.fn();
const source = {
  environmentId: EnvironmentId.make("env-source"),
  threadId: ThreadId.make("thread-1"),
};
const destination = {
  environmentId: EnvironmentId.make("env-target"),
  label: "Laptop",
  projectId: null,
  reason: "Add it there first.",
  projectSelectionRequired: true,
  canProvisionProject: true,
};
const start = vi.fn(() => AsyncResult.success({}));
const checked = vi.fn();
const preview = {
  action: "clone",
  repository: "https://github.com/acme/repo.git",
  workspaceRoot: "/src/repo/apps/web",
  subdirectory: "apps/web",
};
const allowed = Atom.make(true);
const ready = Atom.make(
  AsyncResult.success({ ...preview, projectId: null, repositoryRoot: "/src/repo" }),
);
const idle = Atom.make(AsyncResult.initial());
const Slot = ({ children }: { children?: ReactNode }) => children;
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ScrollView: Slot,
  View: Slot,
  Pressable: ({ onPress, children }: { onPress: () => void; children: ReactNode }) => (
    <button onClick={onPress}>{children}</button>
  ),
}));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn() }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: Slot }));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: Slot }));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../components/ui/AppText", () => ({ AppText: Slot }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    onPress,
    label,
    disabled,
  }: {
    onPress: () => void;
    label: string;
    disabled: boolean;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../native/StackHeader", () => ({ NativeStackScreenOptions: Slot }));
vi.mock("../../state/use-thread-outbox", () => ({ useQueuedThreadKeys: () => new Set() }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => start }));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: Atom.make(
    new Map([[source.environmentId, { environment: { capabilities: { peerLinks: true } } }]]),
  ),
}));
vi.mock("@t3tools/client-runtime/state/peerLinks", () => ({
  createThreadHandoffEnvironmentAtoms: () => ({
    start: { permissionAtom: () => allowed },
    options: () =>
      Atom.make(
        AsyncResult.success({
          options: [
            destination,
            { ...destination, label: "Other", environmentId: EnvironmentId.make("other") },
          ],
        }),
      ),
    previewProvisionAtom: (thread: unknown, target: EnvironmentId | undefined) => {
      if (!target) return idle;
      checked(thread, target);
      return ready;
    },
  }),
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string, params: unknown) => ({ name, params }) },
  useNavigation: () => ({ dispatch, goBack: vi.fn(), isFocused: () => true }),
}));
vi.mock("../../state/entities", () => ({
  useThreadShell: () => ({ projectId: "project-source" }),
  useProject: () => ({
    title: "web",
    workspaceRoot: "/home/me/repo/apps/web",
    repositoryIdentity: {
      canonicalKey: "github.com/acme/repo",
      rootPath: "/home/me/repo",
      locator: { remoteUrl: "https://github.com/acme/repo.git" },
    },
  }),
  useProjects: () => [],
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../components/ui/ListChoiceRow", () => ({ ListChoiceRow: () => null }));
vi.mock("../settings/components/SettingsSection", () => ({ SettingsSection: () => null }));

const { useHandoffProject } = await import("./useHandoffProject");

it("clones a nested source project with its folder below the repository root", () => {
  let clone: (() => void) | undefined;
  function Probe() {
    const result = useHandoffProject(source, { ...destination, canProvisionProject: false }, false);
    useLayoutEffect(() => {
      clone = result.clone;
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
  clone!();
  act(() => root.unmount());

  expect(dispatch).toHaveBeenCalledWith({
    name: "AddProjectDestination",
    params: expect.objectContaining({
      environmentId: EnvironmentId.make("env-target"),
      remoteUrl: "https://github.com/acme/repo.git",
      subdirectory: "apps/web",
    }),
  });
});

const { ThreadHandoffSheet } = await import("./ThreadHandoffSheet");

it("checks only the tapped machine and waits for confirmation before cloning", async () => {
  const view = document.createElement("div");
  const root = createRoot(view);
  const button = (label: string) => {
    const match = [...view.querySelectorAll("button")].find((item) => item.textContent === label);
    if (!match) throw new Error("Missing button " + label);
    return match;
  };
  act(() => root.render(<ThreadHandoffSheet route={{ params: source }} />));
  expect(checked).not.toHaveBeenCalled();
  act(() => button("Laptop").click());
  expect(checked).toHaveBeenCalledWith(source, destination.environmentId);
  expect(new Set(checked.mock.calls.map(([, target]) => target))).toEqual(
    new Set([destination.environmentId]),
  );
  expect(view.textContent).toContain(preview.workspaceRoot);
  expect(start).not.toHaveBeenCalled();
  await act(async () => button("Clone and move to Laptop").click());
  expect(start).toHaveBeenCalledExactlyOnceWith({
    environmentId: source.environmentId,
    input: {
      threadId: source.threadId,
      environmentId: destination.environmentId,
      provisionProject: preview,
    },
  });
  act(() => root.unmount());
});
