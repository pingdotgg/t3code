import { deriveThreadActiveSteps } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import { NodeId, PlanId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act, type CSSProperties, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ActiveTaskSteps, type ActiveTaskProgress } from "./ActiveTaskSteps";

vi.mock("react-native", () => ({
  StyleSheet: { hairlineWidth: 1, absoluteFill: {} },
  View: (props: { children?: ReactNode; testID?: string; style?: CSSProperties }) => (
    <div data-testid={props.testID} style={props.style}>
      {props.children}
    </div>
  ),
  ScrollView: (props: {
    children?: ReactNode;
    nestedScrollEnabled?: boolean;
    style?: CSSProperties;
  }) => (
    <div data-checklist-scroll={props.nestedScrollEnabled} style={props.style}>
      {props.children}
    </div>
  ),
  Pressable: (props: {
    children?: ReactNode;
    accessibilityLabel: string;
    accessibilityState: { expanded: boolean };
    onPress: () => void;
  }) => (
    <button
      aria-label={props.accessibilityLabel}
      aria-expanded={props.accessibilityState.expanded}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
}));
vi.mock("react-native-svg", () => ({
  default: ({ children }: { children?: ReactNode }) => <svg>{children}</svg>,
  Defs: ({ children }: { children?: ReactNode }) => <defs>{children}</defs>,
  LinearGradient: ({ children, id }: { children?: ReactNode; id: string }) => (
    <linearGradient id={id}>{children}</linearGradient>
  ),
  Rect: ({ fill }: { fill: string }) => <rect fill={fill} />,
  Stop: ({ stopColor }: { stopColor: string }) => <stop stopColor={stopColor} />,
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    themeAppearance: "dark",
    themeId: "t3-code",
    themeVariables: {
      "--color-card": "#110e20",
      "--color-border-subtle": "#34214e",
      "--color-separator": "#34214e",
      "--color-foreground-muted": "#b5acce",
      "--color-danger-foreground": "#ff91a8",
      "--color-primary-text": "#c2adff",
    },
  }),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { children?: ReactNode; accessibilityLabel?: string }) => (
    <span aria-label={props.accessibilityLabel}>{props.children}</span>
  ),
}));

const run = RunId.make("run");
const nextRun = RunId.make("next");
const thread = ThreadId.make("thread");
const started = DateTime.makeUnsafe("2026-11-29T00:00:00Z");
const inspect = { id: "1", text: "Inspect", status: "running" } as const;
const verify = { id: "2", text: "Verify", status: "pending" } as const;
const first = {
  kind: "todo_list",
  id: PlanId.make("plan"),
  nodeId: NodeId.make("node"),
  status: "active",
  runId: run,
  threadId: thread,
  steps: [inspect, verify],
} as const;
const updated = {
  ...first,
  steps: [
    { ...inspect, status: "completed" },
    { ...verify, status: "running" },
  ],
} as const;
const cleared = { ...first, id: PlanId.make("clear"), runId: nextRun, steps: [] } as const;

function Fixture({
  items,
  activeRun = run,
  selectedThread = thread,
  newerStarted = false,
}: {
  items: ReadonlyArray<typeof first | typeof updated | typeof cleared>;
  activeRun?: RunId | null;
  selectedThread?: ThreadId;
  newerStarted?: boolean;
}) {
  const progress = deriveThreadActiveSteps(
    {
      thread: { id: selectedThread },
      plans: items,
      runs: [
        { id: run, ordinal: 1, startedAt: started },
        { id: nextRun, ordinal: 2, startedAt: newerStarted ? started : null },
      ],
      visibleTurnItems: [],
    },
    activeRun,
  );
  return progress ? <ActiveTaskSteps key={progress.id} progress={progress} /> : null;
}

function renderTaskSteps() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  return {
    container,
    button: () => container.querySelector("button"),
    render: (node: ReactNode) => act(() => root.render(node)),
    [Symbol.dispose]() {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

it("expands native progress, resyncs a snapshot, and hides cleared or foreign progress", () => {
  using screen = renderTaskSteps();
  const { container, button, render } = screen;
  render(<Fixture items={[]} />);
  expect(button()).toBeNull();
  render(<Fixture items={[first]} />);
  expect(button()?.getAttribute("aria-label")).toBe("Step 1 of 2: Inspect");
  expect(button()?.getAttribute("aria-expanded")).toBe("false");
  expect(container.querySelector("[data-checklist-scroll]")).toBeNull();
  act(() => button()?.click());
  expect(button()?.getAttribute("aria-expanded")).toBe("true");
  expect(container.querySelector('[aria-label="Verify (Pending)"]')).not.toBeNull();
  render(<Fixture items={[updated]} />);
  expect(button()?.getAttribute("aria-label")).toBe("Step 2 of 2: Verify");
  expect(container.querySelector('[aria-label="Inspect (Completed)"]')).not.toBeNull();
  act(() => button()?.click());
  expect(button()?.getAttribute("aria-expanded")).toBe("false");
  expect(container.querySelector("[data-checklist-scroll]")).toBeNull();
  render(<Fixture items={[updated]} activeRun={null} newerStarted />);
  expect(button()).toBeNull();
  render(<Fixture items={[updated]} activeRun={nextRun} />);
  expect(button()).toBeNull();
  render(<Fixture items={[updated]} activeRun={null} selectedThread={ThreadId.make("foreign")} />);
  expect(button()).toBeNull();
  render(<Fixture items={[updated]} activeRun={null} />);
  expect(button()?.getAttribute("aria-label")).toBe("Step 2 of 2: Verify");
  expect(button()?.getAttribute("aria-expanded")).toBe("false");
  // An older plan can be in the history payload after the newest plan's clear.
  render(<Fixture items={[cleared, updated]} activeRun={null} />);
  expect(button()).toBeNull();
});

type StepStatus = ActiveTaskProgress["steps"][number]["status"];
function progressWithStatuses(statuses: readonly StepStatus[]): ActiveTaskProgress {
  const steps = statuses.map((status, index) => ({
    id: String(index),
    text: `Task ${index + 1}`,
    status,
  }));
  const completedCount = steps.filter((step) => step.status === "completed").length;
  return {
    id: PlanId.make("progress"),
    steps,
    total: steps.length,
    completedCount,
    currentNumber: Math.min(completedCount + 1, steps.length),
    activeStep:
      steps.find((step) => step.status === "running" || step.status === "pending") ?? steps.at(-1),
    isWorking: true,
  };
}

it.each([
  {
    statuses: ["completed", "running", "pending", "skipped"],
    completedColor: "#ec4899",
    label: "Step 2 of 4: Task 2",
  },
  {
    statuses: ["completed", "completed"],
    completedColor: "#22c55e",
    label: "Step 2 of 2: Task 2 (Completed)",
  },
  {
    statuses: ["completed", "failed", "pending", "skipped"],
    completedColor: "#ec4899",
    label: "Step 2 of 4: Task 2 (Failed)",
  },
] as const)(
  "renders one correctly filled segment per $statuses",
  ({ statuses, completedColor, label }) => {
    using screen = renderTaskSteps();
    screen.render(<ActiveTaskSteps progress={progressWithStatuses(statuses)} />);
    const button = screen.button();
    expect(button?.getAttribute("aria-label")).toBe(label);
    const segments = Array.from(
      button?.querySelectorAll<HTMLElement>("[data-testid^=thread-task-segment-]") ?? [],
    );
    expect(segments.map((segment) => segment.dataset.testid)).toEqual(
      statuses.map((status) => `thread-task-segment-${status}`),
    );
    expect(
      segments.map((segment) => segment.querySelector("stop")?.getAttribute("stop-color")),
    ).toEqual(
      statuses.map((status) =>
        status === "completed" ? completedColor : status === "running" ? "#ff54b0" : undefined,
      ),
    );
    if (statuses.some((status) => status === "failed")) {
      expect(segments[1]?.style.backgroundColor).not.toBe(segments[2]?.style.backgroundColor);
    }
    if (statuses.some((status) => status === "skipped")) {
      expect(segments[2]?.style.backgroundColor).toBe(segments[3]?.style.backgroundColor);
    }
    act(() => button?.click());
    const checklist = screen.container.querySelector("[data-checklist-scroll]");
    expect(
      Array.from(checklist?.querySelectorAll("[aria-label]") ?? [], (row) =>
        row.getAttribute("aria-label"),
      ),
    ).toEqual(
      statuses.map(
        (status, index) => `Task ${index + 1} (${status[0]?.toUpperCase()}${status.slice(1)})`,
      ),
    );
  },
);

it("keeps all twelve steps in a bounded, independently scrollable checklist", () => {
  using screen = renderTaskSteps();
  const statuses = Array.from({ length: 12 }, (_, index) => (index === 0 ? "running" : "pending"));
  screen.render(<ActiveTaskSteps progress={progressWithStatuses(statuses)} />);
  const button = screen.button();
  expect(button?.querySelectorAll("[data-testid^=thread-task-segment-]")).toHaveLength(12);
  act(() => button?.click());
  const checklist = screen.container.querySelector<HTMLElement>('[data-checklist-scroll="true"]');
  expect(checklist?.style.maxHeight).toBe("192px");
  expect(checklist?.querySelector('[aria-label="Task 12 (Pending)"]')).not.toBeNull();
});
