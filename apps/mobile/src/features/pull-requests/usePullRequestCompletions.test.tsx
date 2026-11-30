import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../../state/pull-requests", () => ({
  composerPullRequests: { filterOptions: () => "options" },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: {
      authors: [],
      references: [{ reference: "#123", kind: "issue", number: 123, title: "", state: "open" }],
    },
    isPending: false,
    error: null,
  }),
}));
vi.mock("../../state/queries", () => ({ useDebouncedValue: <A,>(value: A) => value }));

import { usePullRequestCompletions } from "./usePullRequestCompletions";

function renderCompletions(value: string, maxLength: number) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const onChangeValue = vi.fn();
  let completions!: ReturnType<typeof usePullRequestCompletions>;
  function Probe() {
    completions = usePullRequestCompletions({
      environmentId: "environment",
      projectId: "project",
      value,
      onChangeValue,
      maxLength,
      support: { referenceSigils: ["#"] } as never,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
  act(() =>
    completions.onSelectionChange({
      nativeEvent: { selection: { start: value.length, end: value.length } },
    } as never),
  );
  return {
    onChangeValue,
    select: () => act(() => completions.select(completions.candidates[0]!)),
    [Symbol.dispose]: () => act(() => root.unmount()),
  };
}

it("does not insert a completion that would pass the field's length limit", () => {
  using completions = renderCompletions("see #1", 8);
  completions.select();
  expect(completions.onChangeValue).not.toHaveBeenCalled();
});

it("inserts a completion that fits the field's length limit", () => {
  using completions = renderCompletions("see #1", 9);
  completions.select();
  expect(completions.onChangeValue).toHaveBeenCalledWith("see #123 ");
});
