import { RegistryContext } from "@effect/atom-react";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type ButtonProps = { label: string; loading?: boolean; onPress: () => void };
const mocks = vi.hoisted(() => {
  let markLoaded!: () => void;
  const loaded = new Promise<void>((resolve) => (markLoaded = resolve));
  let ids = 0;
  return {
    write: vi.fn<(file: unknown, contents: string) => Promise<void>>(),
    goBack: vi.fn(),
    isFocused: vi.fn(() => true),
    button: null as ButtonProps | null,
    saving: Promise.resolve() as Promise<unknown>,
    changeText: (_text: string) => {},
    uuid: () => `comment-${++ids}`,
    loaded,
    markLoaded,
  };
});
vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
  },
  File: class {
    // The draft store reads this once while loading and sets ready in the same tick.
    get exists() {
      mocks.markLoaded();
      return false;
    }
  },
  Paths: { document: {} },
}));
vi.mock("../../lib/atomic-file", () => ({ writeFileAtomically: mocks.write }));
vi.mock("../../lib/uuid", () => ({ uuidv4: mocks.uuid }));
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => {
  const runtime = await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>();
  return {
    ...runtime,
    // Save gives the press handler no promise, so the test awaits the one save awaits.
    settlePromise: <A,>(execute: () => Promise<A>) =>
      (mocks.saving = runtime.settlePromise(execute)),
  };
});
vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove() {} }) },
  View: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: mocks.goBack, isFocused: mocks.isFocused }),
  useFocusEffect: () => {},
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: () => {} }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  AppTextInput: (props: { onChangeText: (text: string) => void }) => {
    mocks.changeText = props.onChangeText;
    return null;
  },
}));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: ButtonProps) => {
    mocks.button = props;
    return null;
  },
}));
vi.mock("./PullRequestSheetContent", () => ({
  PullRequestSheetContent: (props: { children: ReactNode; footer: ReactNode }) => (
    <>
      {props.children}
      {props.footer}
    </>
  ),
}));
vi.mock("../../state/pull-requests", async () => {
  const Atom = await import("effect/reactivity/Atom");
  const permissionAtom = () => Atom.make(true);
  return {
    composerPullRequests: {
      detail: () => null,
      update: { permissionAtom },
      updateComment: { permissionAtom },
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => () => mocks.saving }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: { headSha: "head", capabilities: null, url: "https://host/1", title: "Start" },
    isPending: false,
    error: null,
    refresh: () => {},
  }),
}));
vi.mock("./usePullRequestDiff", () => ({ pullRequestTarget: () => ({ input: {} }) }));
vi.mock("./usePullRequestPermissions", () => ({
  usePullRequestPermissions: () => ({ canInlineComment: true, canEditChangeRequest: true }),
}));
vi.mock("./PullRequestCompletionSuggestions", () => ({
  PullRequestCompletionSuggestions: () => null,
}));
vi.mock("./usePullRequestCompletions", () => ({ usePullRequestCompletions: () => ({}) }));

import * as AsyncResult from "effect/reactivity/AsyncResult";
import { PullRequestEditScreen } from "./PullRequestEditScreen";
import { appAtomRegistry } from "../../state/atom-registry";
import { PullRequestInlineCommentScreen } from "./PullRequestInlineCommentScreen";

function renderScreen() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const params = {
    environmentId: "environment",
    projectId: "project",
    repository: "owner/repo",
    number: 1,
    path: "src/a.ts",
    position: { kind: "added" as const, newLine: 3 },
    headSha: "head",
    code: "const a = 1;",
  };
  act(() =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <PullRequestInlineCommentScreen route={{ params } as never} />
      </RegistryContext.Provider>,
    ),
  );
  return { container, [Symbol.dispose]: () => act(() => root.unmount()) };
}

function renderTitleEdit() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  const params = { environmentId: "environment", field: "title" };
  act(() =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <PullRequestEditScreen route={{ params } as never} />
      </RegistryContext.Provider>,
    ),
  );
  return { [Symbol.dispose]: () => act(() => root.unmount()) };
}

it("does not keep a late keyboard correction of a saved title", async () => {
  const saved = Promise.withResolvers<unknown>();
  mocks.saving = saved.promise;
  {
    using _screen = renderTitleEdit();
    act(() => mocks.changeText("Adds teh"));
    act(() => mocks.button?.onPress());
    act(() => mocks.changeText("Adds the"));
    await act(async () => saved.resolve(AsyncResult.success(undefined)));
    act(() => mocks.changeText("Adds the notes"));
  }
  // Nothing was restored, so there is nothing to save.
  using _reopened = renderTitleEdit();
  expect(mocks.button).toMatchObject({ label: "Save", disabled: true });
});

it("keeps a new comment open after a failed save and saves it once on retry", async () => {
  using screen = renderScreen();
  const { container } = screen;
  await act(() => mocks.loaded);
  act(() => mocks.changeText("Rename this"));
  const failure = Promise.withResolvers<void>();
  mocks.write.mockImplementationOnce(async () => {
    await failure.promise;
    throw new Error("ENOSPC");
  });
  act(() => mocks.button?.onPress());
  expect(mocks.button).toMatchObject({ label: "Saving…", loading: true });
  await act(async () => {
    failure.resolve();
    await mocks.saving;
  });
  expect(mocks.button).toMatchObject({ label: "Save draft", loading: false });
  expect(container.textContent).toContain("could not be saved on this device");
  expect(mocks.goBack).not.toHaveBeenCalled();

  mocks.write.mockResolvedValueOnce(undefined);
  act(() => mocks.button?.onPress());
  await act(() => mocks.saving);
  expect(mocks.goBack).toHaveBeenCalledTimes(1);
  const written = JSON.parse(mocks.write.mock.lastCall?.[1] ?? "{}");
  expect(
    Object.values(written.drafts).flatMap((draft) => (draft as { comments: unknown[] }).comments),
  ).toEqual([expect.objectContaining({ id: "comment-1", body: "Rename this" })]);
});
