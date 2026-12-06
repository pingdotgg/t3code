import "~/index.css";
import { EnvironmentId, ThreadId, type DispatchPairSnapshotStatus } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../../test/render";
import { PairTimelineSlot } from "./PairTimelineSlot";

const planner = ThreadId.make("thread-planner");
const environmentId = EnvironmentId.make("env-local");

type Role = "planner" | "driver" | "supervisor";

const state = vi.hoisted(() => ({
  found: null as { pair: { initiative: string; lifecycle: string }; role: string } | null,
  snapshot: null as { status: string; detail: string } | null,
}));

vi.mock("./pairState", () => ({
  usePairForThread: () => state.found,
  useDispatchPairSnapshot: () => state.snapshot,
}));
vi.mock("./PairCard", () => ({
  PairCard: (props: { pair: { initiative: string } }) => (
    <div data-testid="pair-card">{props.pair.initiative}</div>
  ),
}));
vi.mock("./PairStartCard", () => ({
  PairStartCard: (props: { pair: { initiative: string }; plannerThreadId: string }) => (
    <div data-testid="start-card">
      {props.pair.initiative} on {props.plannerThreadId}
    </div>
  ),
}));

const STALE = "Dispatch can't be read right now. Showing what it last reported.";

function show(input: {
  readonly lifecycle?: string;
  readonly role?: Role | null;
  readonly status?: DispatchPairSnapshotStatus | null;
  readonly detail?: string;
}) {
  const { lifecycle = "running", role = "planner", status = "ready", detail = "" } = input;
  state.found = role === null ? null : { pair: { initiative: "notes-ux", lifecycle }, role };
  state.snapshot = status === null ? null : { status, detail };
  return render(<PairTimelineSlot environmentId={environmentId} threadId={planner} />);
}

describe("PairTimelineSlot", () => {
  it("shows the start card, and only it, while the pair is proposed", async () => {
    await using _screen = await show({ lifecycle: "proposed" });
    await expect
      .element(page.getByTestId("start-card"))
      .toHaveTextContent("notes-ux on thread-planner");
    expect(page.getByTestId("pair-card").query()).toBeNull();
  });

  it("shows one quiet line, and neither card, once the pair is declined", async () => {
    await using _screen = await show({ lifecycle: "declined" });
    await expect
      .element(page.getByText("The notes-ux pair isn't running from this chat."))
      .toBeVisible();
    expect(page.getByTestId("pair-card").query()).toBeNull();
    expect(page.getByTestId("start-card").query()).toBeNull();
  });

  it("keeps the stale line under the declined line when dispatch is unreadable", async () => {
    await using _screen = await show({ lifecycle: "declined", status: "unreadable" });
    await expect.element(page.getByText(/isn't running from this chat/)).toBeVisible();
    await expect.element(page.getByText(STALE)).toBeVisible();
  });

  it.each(["starting", "running", "paused", "stopped", "settled"])(
    "shows the pair card, not the start card, once the pair is %s",
    async (lifecycle) => {
      await using _screen = await show({ lifecycle });
      await expect.element(page.getByTestId("pair-card")).toHaveTextContent("notes-ux");
      expect(page.getByTestId("start-card").query()).toBeNull();
    },
  );

  it.each(["driver", "supervisor"] as const)("shows nothing on the %s seat", async (role) => {
    await using screen = await show({ role, lifecycle: "running" });
    expect(screen.container.textContent).toBe("");
  });

  it("shows nothing, not even the stale line, on a seat when dispatch is unreadable", async () => {
    await using screen = await show({ role: "driver", status: "unreadable" });
    expect(screen.container.textContent).toBe("");
  });

  it("shows nothing on a thread without a pair, whether the snapshot is ready, loading or failed", async () => {
    for (const status of ["ready", null, "unreadable"] as const) {
      await using screen = await show({ role: null, status });
      expect(screen.container.textContent).toBe("");
    }
  });

  it("shows no stale line while the snapshot is ready", async () => {
    await using screen = await show({ status: "ready" });
    expect(screen.container.textContent).not.toContain("Dispatch can't be read");
  });

  it("shows no stale line while the snapshot has not loaded", async () => {
    await using screen = await show({ status: null });
    expect(screen.container.textContent).not.toContain("Dispatch can't be read");
  });

  it.each(["dp-missing", "dp-incompatible", "operator-unbound", "unreadable"] as const)(
    "keeps the card and adds the stale line when dispatch is %s",
    async (status) => {
      await using _screen = await show({ status, detail: "dp status failed" });
      await expect.element(page.getByTestId("pair-card")).toBeVisible();
      await expect.element(page.getByText(STALE)).toBeVisible();
    },
  );

  it("keeps the start card under the stale line for a proposed pair", async () => {
    await using _screen = await show({ lifecycle: "proposed", status: "unreadable" });
    await expect.element(page.getByTestId("start-card")).toBeVisible();
    await expect.element(page.getByText(STALE)).toBeVisible();
  });

  it("shows dispatch's own detail in a tooltip on the stale line", async () => {
    await using _screen = await show({ status: "unreadable", detail: "dp exited with code 2" });
    await userEvent.hover(page.getByText(STALE));
    await expect.element(page.getByText("dp exited with code 2")).toBeVisible();
  });

  it("drops the stale line when the snapshot is ready again", async () => {
    await using screen = await show({ status: "unreadable", detail: "x" });
    await expect.element(page.getByText(STALE)).toBeVisible();
    state.snapshot = { status: "ready", detail: "" };
    await screen.rerender(<PairTimelineSlot environmentId={environmentId} threadId={planner} />);
    expect(page.getByText(STALE).query()).toBeNull();
    await expect.element(page.getByTestId("pair-card")).toBeVisible();
  });
});
