import {
  EnvironmentId,
  ThreadId,
  type PluginThreadCards,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { SidebarJarvisCount, useJarvisWaitingCount } from "./SidebarJarvisCount";

const testState = vi.hoisted(() => ({
  cards: null as unknown,
  refs: [] as unknown[],
}));

vi.mock(import("../../pluginCards/core/usePluginCards"), () => ({
  usePluginThreadCards: (threadRef) => {
    testState.refs.push(threadRef);
    return threadRef === null ? null : (testState.cards as PluginThreadCards | null);
  },
}));

const threadId = ThreadId.make("today");
const threadRef: ScopedThreadRef = { environmentId: EnvironmentId.make("local"), threadId };
const AT = "2026-12-01T08:00:00.000Z";
const HASH = "abc123";

function setup(cards: ReadonlyArray<unknown> | null) {
  testState.cards = cards === null ? null : { threadId, cards };
  testState.refs = [];
}

function proposal(id: string, state: "proposed" | "succeeded") {
  return {
    id: `jarvis.proposal:${id}`,
    threadId,
    kind: "jarvis.proposal",
    placement: { type: "time", at: AT },
    updatedAt: AT,
    actions:
      state === "proposed"
        ? [
            { id: `confirm:${HASH}`, label: "Confirm", type: "command" },
            { id: `cancel:${HASH}`, label: "Cancel", type: "command" },
          ]
        : [],
    data: {
      card: {
        id,
        threadId,
        kind: "reply",
        title: `Card ${id}`,
        source: "group/app",
        ask: "Reply?",
        context: null,
        options: [],
        effectText: "Reply",
        effectHash: HASH,
        state,
        reason: null,
        proposedAt: AT,
        decidedAt: null,
        settledAt: null,
        expiresAt: null,
        outcome: null,
      },
    },
  };
}

const otherKind = {
  id: "gitty.push:1",
  threadId,
  kind: "gitty.push",
  placement: { type: "time", at: AT },
  updatedAt: AT,
  actions: [{ id: "push", label: "Push", type: "command" }],
  data: {},
};

const proposals = (count: number) =>
  Array.from({ length: count }, (_, index) => proposal(String(index), "proposed"));

function Harness({ threadRef }: { threadRef: ScopedThreadRef | null }) {
  const count = useJarvisWaitingCount(threadRef);
  return (
    <span data-testid="row">
      <SidebarJarvisCount count={count} />
    </span>
  );
}

describe("SidebarJarvisCount", () => {
  it("shows nothing before the first snapshot", async () => {
    setup(null);
    await using screen = await render(<Harness threadRef={threadRef} />);
    expect(screen.getByTestId("row").element().textContent).toBe("");
  });

  it("keeps the count at full sidebar contrast when its row recedes", async () => {
    setup(proposals(2));
    await using screen = await render(<Harness threadRef={threadRef} />);
    const count = screen.getByTestId("row").element().firstElementChild;
    expect(count?.classList.contains("text-sidebar-foreground")).toBe(true);
  });

  it("shows nothing when no card is waiting", async () => {
    setup([proposal("done", "succeeded"), otherKind]);
    await using screen = await render(<Harness threadRef={threadRef} />);
    expect(screen.getByTestId("row").element().textContent).toBe("");
  });

  it("counts actionable proposals, hidden from assistive tech, and lowers as one settles", async () => {
    setup([
      proposal("a", "proposed"),
      proposal("b", "succeeded"),
      proposal("c", "proposed"),
      otherKind,
    ]);
    await using screen = await render(<Harness threadRef={threadRef} />);
    const row = screen.getByTestId("row");
    expect(row.element().textContent).toBe("2");
    expect(row.element().firstElementChild?.getAttribute("aria-hidden")).toBe("true");

    setup([proposal("a", "proposed"), proposal("b", "succeeded"), proposal("c", "succeeded")]);
    await screen.rerender(<Harness threadRef={threadRef} />);
    expect(row.element().textContent).toBe("1");

    setup([proposal("a", "succeeded")]);
    await screen.rerender(<Harness threadRef={threadRef} />);
    expect(row.element().textContent).toBe("");
  });

  it.each([
    [99, "99"],
    [100, "99+"],
  ])("shows %i waiting as %s", async (count, text) => {
    setup(proposals(count));
    await using screen = await render(<Harness threadRef={threadRef} />);
    expect(screen.getByTestId("row").element().textContent).toBe(text);
  });

  it("never subscribes with a ref when the row passes none", async () => {
    setup(proposals(3));
    await using screen = await render(<Harness threadRef={null} />);
    expect(screen.getByTestId("row").element().textContent).toBe("");
    expect(testState.refs.length).toBeGreaterThan(0);
    expect(testState.refs.every((ref) => ref === null)).toBe(true);
  });
});
