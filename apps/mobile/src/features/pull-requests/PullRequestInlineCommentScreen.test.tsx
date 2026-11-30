import { RegistryContext } from "@effect/atom-react";
import * as Schema from "effect/Schema";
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
    selectAt: (_cursor: number) => {},
    completions: null as { candidates: never[]; select: (completion: never) => void } | null,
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
  AppTextInput: (props: {
    onChangeText: (text: string) => void;
    onSelectionChange: (event: never) => void;
  }) => {
    mocks.changeText = props.onChangeText;
    mocks.selectAt = (cursor) =>
      props.onSelectionChange({
        nativeEvent: { selection: { start: cursor, end: cursor } },
      } as never);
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
vi.mock("../../state/pull-requests", () => ({
  composerPullRequests: { detail: () => "detail", filterOptions: () => "options" },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: string) => ({
    data:
      query === "options"
        ? {
            authors: [],
            references: [
              { reference: "#123", kind: "issue", number: 123, title: "", state: "open" },
            ],
          }
        : { headSha: "head", capabilities: { referenceSigils: ["#"] } },
    isPending: false,
    error: null,
    refresh: () => {},
  }),
}));
vi.mock("../../state/queries", () => ({ useDebouncedValue: <A,>(value: A) => value }));
vi.mock("./usePullRequestDiff", () => ({ pullRequestTarget: () => null }));
vi.mock("./usePullRequestPermissions", () => ({
  usePullRequestPermissions: () => ({ canInlineComment: true }),
}));
vi.mock("./PullRequestCompletionSuggestions", () => ({
  PullRequestCompletionSuggestions: (props: { completions: typeof mocks.completions }) => {
    mocks.completions = props.completions;
    return null;
  },
}));

import { appAtomRegistry } from "../../state/atom-registry";
import { PullRequestInlineCommentScreen } from "./PullRequestInlineCommentScreen";
import { ReviewDraftDocument } from "./pullRequestReviewDrafts";

const decodeWrittenDrafts = Schema.decodeUnknownSync(Schema.fromJsonString(ReviewDraftDocument));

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

it("does not go back again when the editor was dismissed before its save finished", async () => {
  using _screen = renderScreen();
  await act(() => mocks.loaded);
  mocks.goBack.mockClear();
  act(() => mocks.changeText("Rename this"));
  const write = Promise.withResolvers<void>();
  mocks.write.mockImplementationOnce(() => write.promise);
  act(() => mocks.button?.onPress());
  mocks.isFocused.mockReturnValue(false);
  await act(async () => {
    write.resolve();
    await mocks.saving;
  });
  expect(mocks.goBack).not.toHaveBeenCalled();
});

it("keeps a saved comment readable when a completion would pass the length limit", async () => {
  using _screen = renderScreen();
  await act(() => mocks.loaded);
  const body = `${"x".repeat(65533)} #1`;
  act(() => mocks.changeText(body));
  act(() => mocks.selectAt(body.length));
  expect(mocks.completions?.candidates).toHaveLength(1);
  act(() => mocks.completions?.select(mocks.completions.candidates[0]!));
  mocks.write.mockResolvedValueOnce(undefined);
  act(() => mocks.button?.onPress());
  await act(() => mocks.saving);
  const written = decodeWrittenDrafts(mocks.write.mock.lastCall?.[1]);
  expect(Object.values(written.drafts).flatMap((draft) => draft.comments)).toContainEqual(
    expect.objectContaining({ body }),
  );
});
