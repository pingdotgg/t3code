import type {
  DetectedManualStepEntry,
  ManualStepsView,
  MemoryStarvationEntry,
} from "@t3tools/client-runtime/state/manualSteps";
import {
  selectOperatorBlockers,
  type OperatorUsageHold,
} from "@t3tools/client-runtime/state/operator-blockers";
import type {
  DetectedManualStep,
  EnvironmentId,
  ManualStep,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { useEffect, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { axeViolations } from "../../../test/axe";
import { render } from "../../../test/render";
import { SidebarNeedsYouPanel } from "./SidebarNeedsYouPanel";
import { AutomationRepairRows, SidebarNeedsYouSystemGroup } from "./SidebarNeedsYouSystemGroup";
import { useSignInWalk } from "./useSignInWalk";

const environmentId = "environment-mac" as EnvironmentId;

const state = vi.hoisted(() => ({
  retried: [] as string[],
  /** Holds a retry until it settles, then answers that the account is still limited. */
  stillLimited: null as Promise<void> | null,
  refreshed: 0,
  /** The sign-ins the server lists as done once it is asked again. */
  signedIn: [] as string[],
  /** What the server does once an action succeeds: the blocker leaves its list. */
  lift: (_ids: ReadonlyArray<string>) => {},
  /** A blocker the server starts listing later. */
  add: (_entry: DetectedManualStepEntry) => {},
}));

// The server answers each retry by lifting the hold, as it does for a real account.
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async (input: { input: { instanceId: string } }) => {
    state.retried.push(input.input.instanceId);
    if (state.stillLimited) {
      await state.stillLimited;
      return { _tag: "Success", value: { limitedUntil: null } };
    }
    state.lift([input.input.instanceId]);
    return { _tag: "Success", value: {} };
  },
}));

vi.mock("../../state/server", async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await importOriginal<typeof import("../../state/server")>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      retryUsageLimit: {
        ...actual.serverEnvironment.retryUsageLimit,
        permissionAtom: () => Atom.make(true),
      },
    },
  };
});

// The walk itself is real. Its MCP step reads the server's answer, which here says it worked.
vi.mock("../../state/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/query")>()),
  useEnvironmentQuery: () => ({ data: { phase: "succeeded" }, error: null }),
}));

vi.mock("../mcp/McpSignInFlow", () => ({ McpSignInFlow: () => null }));

// Asking the list again is how the server's new answer reaches the sidebar.
vi.mock("../../state/manualSteps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/manualSteps")>()),
  useManualSteps: () => ({
    state: null,
    refresh: () => {
      state.refreshed += 1;
      state.lift(state.signedIn);
    },
  }),
}));

const detected = (
  kind: DetectedManualStep["kind"],
  instanceId: string,
  serverName?: string,
): DetectedManualStepEntry =>
  ({
    environmentId,
    step: {
      id: `${kind}:${instanceId}`,
      kind,
      machine: "Mac",
      instanceId,
      driver: "claudeAgent",
      accountName: instanceId,
      ...(serverName ? { serverName } : {}),
    },
  }) as DetectedManualStepEntry;

const hold = (instanceId: string, apiCredit = false): OperatorUsageHold => ({
  environmentId,
  machine: "Mac",
  instanceId: instanceId as ProviderInstanceId,
  accountName: instanceId,
  hold: { instanceId: instanceId as ProviderInstanceId, ...(apiCredit ? { apiCredit } : {}) },
});

const view = (
  detectedEntries: ReadonlyArray<DetectedManualStepEntry>,
  steps: ReadonlyArray<ManualStep>,
): ManualStepsView => ({
  status: "listed",
  groups: [{ machine: "Mac", steps, detected: detectedEntries }],
  classes: [],
  count: detectedEntries.length + steps.length,
  reviewEnvironmentId: null,
  chatHosts: [],
  readFailures: [],
  coverage: { read: 0, total: 0, oldestReadAt: null },
});

/** Holds what the server would list, and drops a blocker once its action lifts it. */
function Harness(props: {
  readonly detected?: ReadonlyArray<DetectedManualStepEntry>;
  readonly holds?: ReadonlyArray<OperatorUsageHold>;
  readonly starvations?: ReadonlyArray<MemoryStarvationEntry>;
  /** Shows the group inside a Needs you box as short as a small window makes it. */
  readonly box?: { readonly waiting: readonly string[]; readonly finished?: readonly string[] };
  /** Shows the group among the thread list's rows, as a window too narrow for the box lays it out. */
  readonly list?: { readonly above: readonly string[]; readonly below: readonly string[] };
}) {
  const [holds, setHolds] = useState(props.holds ?? []);
  const [signIns, setSignIns] = useState(props.detected ?? []);
  const selection = selectOperatorBlockers({
    threads: [],
    manualSteps: view(signIns, []),
    memoryStarvations: props.starvations ?? [],
    usageHolds: holds,
    canRetryHold: () => true,
  });
  useEffect(() => {
    state.retried.length = 0;
    state.stillLimited = null;
    state.refreshed = 0;
    state.signedIn = [];
    state.lift = (ids) => {
      setHolds((current) => current.filter((entry) => !ids.includes(entry.instanceId)));
      setSignIns((current) => current.filter((entry) => !ids.includes(entry.step.id)));
    };
    state.add = (entry) => setSignIns((current) => [...current, entry]);
  }, []);
  // The sidebar owns the walk, so it outlives the group when the last blocker leaves.
  const walk = useSignInWalk();
  const group = <SidebarNeedsYouSystemGroup selection={selection} onSignIn={walk.start} />;
  return (
    <>
      {props.box ? (
        <div className="flex flex-col" style={{ width: 280, maxHeight: 240 }}>
          <SidebarNeedsYouPanel
            rows={props.box.waiting.map(threadRow)}
            laterRows={[]}
            system={group}
            systemCount={selection.blockers.length}
            finishedRows={(props.box.finished ?? []).map(threadRow)}
            onSettleAllFinished={() => {}}
            whileAway={null}
            onCaughtUp={() => {}}
          />
        </div>
      ) : props.list ? (
        <ul role="presentation" style={{ width: 280 }}>
          {props.list.above.map(threadRow)}
          <li role="none">{group}</li>
          {props.list.below.map(threadRow)}
        </ul>
      ) : (
        group
      )}
      {walk.dialog}
    </>
  );
}

const threadRow = (title: string): ReactNode => (
  <li key={title} role="none">
    <div role="treeitem" tabIndex={-1} aria-selected="false" data-sidebar-row={title}>
      {title}
    </div>
  </li>
);

const numbered = (label: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${label} ${index + 1}`);

it("Retry lifts a held account in place and keeps focus in the group", async () => {
  await using screen = await render(<Harness holds={[hold("codex"), hold("claude")]} />, {
    router: "/",
  });
  const group = screen.getByRole("group", { name: "System items" });
  await expect
    .element(group.getByRole("button", { name: /^System items/ }))
    .toHaveAttribute("aria-expanded", "true");
  const retry = screen.getByRole("button", { name: "Try again: claude (Mac)" });
  await expect.element(retry).toBeVisible();
  expect(await axeViolations(screen.container)).toEqual([]);
  (retry.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  expect(state.retried).toEqual(["claude"]);
  await expect
    .element(screen.getByRole("button", { name: "Try again: claude (Mac)" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Try again: codex (Mac)" }))
    .toHaveFocus();
});

it("a sign-in that worked leaves its row at once, without waiting for the next poll", async () => {
  await using screen = await render(
    <Harness
      detected={[
        detected("mcp-needs-auth", "codex", "linear"),
        detected("mcp-needs-auth", "claude", "notion"),
      ]}
    />,
    { router: "/" },
  );
  state.signedIn = ["mcp-needs-auth:codex"];
  const rows = screen.getByRole("list", { name: "Blocked by the system" });
  await rows.getByRole("button", { name: /^Sign in to linear/ }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  // The walk is modal, so the rows behind it are read from the page, not through roles.
  const signInButtons = () =>
    [...document.querySelectorAll("[data-system-row] button")].map((button) =>
      button.getAttribute("aria-label"),
    );
  await expect.poll(signInButtons).toHaveLength(1);
  expect(signInButtons()[0]).toMatch(/^Sign in to notion/);
  expect(state.refreshed).toBeGreaterThan(0);
});

it("a one-step walk outlives its last blocker through Finish and Done, and a later blocker does not reopen it", async () => {
  await using screen = await render(
    <Harness detected={[detected("mcp-needs-auth", "codex", "linear")]} />,
    { router: "/" },
  );
  state.signedIn = ["mcp-needs-auth:codex"];
  await screen.getByRole("button", { name: /^Sign in to linear/ }).click();
  // The refresh took the only blocker, and the group with it; the walk goes on.
  await expect.poll(() => document.querySelectorAll("[data-system-row]").length).toBe(0);
  await expect.element(page.getByRole("button", { name: "Finish" })).toBeVisible();
  await page.getByRole("button", { name: "Finish" }).click();
  await expect.element(page.getByText("Sign-ins finished")).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  state.add(detected("mcp-needs-auth", "claude", "notion"));
  await expect.element(screen.getByRole("button", { name: /^Sign in to notion/ })).toBeVisible();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("two sign-ins offer one batch action named for its target", async () => {
  await using screen = await render(
    <Harness
      detected={[
        detected("mcp-needs-auth", "a", "linear"),
        detected("mcp-needs-auth", "b", "notion"),
      ]}
    />,
    { router: "/" },
  );
  await screen.getByRole("button", { name: "Sign in to all 2 MCP server sign-ins" }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await expect.element(page.getByText(/1 of 2/)).toBeVisible();
});

it("an API-credit hold says a check can bill before the click and never joins Retry all", async () => {
  await using screen = await render(
    <Harness holds={[hold("a", true), hold("b", true), hold("c"), hold("d")]} />,
    { router: "/" },
  );
  const credit = screen.getByRole("button", { name: "Check API credit: a (Mac)" });
  await expect.element(credit).toHaveAccessibleDescription(/billed/);
  await screen.getByRole("button", { name: "Retry all 2 held accounts" }).click();
  await expect.poll(() => state.retried.toSorted()).toEqual(["c", "d"]);
});

it("a machine whose memory refuses every scheduled run names its largest process and links to the tasks", async () => {
  await using screen = await render(
    <Harness
      holds={[hold("codex")]}
      starvations={[
        {
          environmentId,
          machine: "Mac",
          since: "2026-12-07T13:00:00.000Z",
          latestAt: "2026-12-07T14:05:00.000Z",
          shortage: { kind: "pressure", totalBytes: 24 * 1024 ** 3, pressure: "warn" },
          holder: { name: "fseventsd", pid: 282, bytes: 9907 * 1024 ** 2 },
        },
      ]}
    />,
    { router: "/" },
  );
  const rows = systemRows();
  expect(rows.map((row) => row.getAttribute("data-ui-usage"))).toEqual([
    "system-blocker:memory-starved",
    "system-blocker:usage-hold",
  ]);
  const row = screen.getByRole("listitem").filter({ hasText: "Scheduled runs skipped for memory" });
  await expect.element(row.getByText(/\. Largest process: fseventsd, 9\.7 GiB\.$/)).toBeVisible();
  await expect
    .element(row.getByRole("link", { name: "Open scheduled tasks on Mac" }))
    .toHaveAttribute("href", "/scheduled-tasks");
  expect(await axeViolations(screen.container)).toEqual([]);
});

it("collapses to three rows, and and-more lists the rest in place with their actions", async () => {
  await using screen = await render(
    <Harness holds={["a", "b", "c", "d"].map((id) => hold(id))} />,
    { router: "/" },
  );
  expect(systemRows()).toHaveLength(3);
  expect(screen.getByRole("button", { name: "Try again: d (Mac)" }).elements()).toHaveLength(0);
  const more = screen.getByRole("button", { name: /^(and 1 more|Show fewer)$/ });
  await expect.element(more).toHaveTextContent("and 1 more");
  await expect.element(more).toHaveAttribute("aria-expanded", "false");
  await more.click();
  await expect.element(more).toHaveAttribute("aria-expanded", "true");
  await expect.element(more).toHaveTextContent("Show fewer");
  await screen.getByRole("button", { name: "Try again: d (Mac)" }).click();
  expect(state.retried).toEqual(["d"]);
  const toggle = screen.getByRole("button", { name: /^System items/ });
  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("a Mac", { exact: true })).not.toBeVisible();
});

it("a short box keeps its threads in view and its system rows apart", async () => {
  await using screen = await render(
    <Harness
      box={{ waiting: ["Approve the command"] }}
      holds={numbered("API credits for account", 8).map((id) => hold(id, true))}
    />,
    { router: "/" },
  );
  await expect.element(screen.getByText("Approve the command")).toBeInViewport({ ratio: 1 });
  await screen.getByRole("button", { name: "and 5 more" }).click();
  await expect.poll(() => document.querySelectorAll("[data-system-row]").length).toBe(8);
  for (const row of document.querySelectorAll("[data-system-row]")) {
    expect(row.scrollHeight).toBeLessThanOrEqual(row.clientHeight);
  }
  const last = screen.getByRole("button", { name: /^Check API credit: API credits for account 8/ });
  last.element().scrollIntoView({ block: "nearest" });
  await expect.element(last).toBeInViewport({ ratio: 1 });
  const box = document.querySelector("section")!.getBoundingClientRect();
  expect(last.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(box.bottom);
});

it("finished threads never push a blocker out of view, and J and K cross it", async () => {
  await using screen = await render(
    <Harness
      box={{ waiting: ["Approve the command"], finished: numbered("Finished", 12) }}
      detected={[detected("login-expired", "claude")]}
    />,
    { router: "/" },
  );
  const approval = screen.getByRole("treeitem", { name: "Approve the command" });
  const blocker = screen
    .getByRole("list", { name: "Blocked by the system" })
    .getByRole("button", { name: /^Sign in/ });
  await expect.element(approval).toBeInViewport({ ratio: 1 });
  await expect.element(blocker).toBeInViewport({ ratio: 1 });
  expect(
    approval.element().compareDocumentPosition(blocker.element()) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  (approval.element() as HTMLElement).focus();
  await userEvent.keyboard("j");
  const finished = screen.getByRole("treeitem", { name: "Finished, not seen (12)" });
  await expect.element(finished).toHaveFocus();
  await expect.element(finished).toBeInViewport({ ratio: 1 });
  await userEvent.keyboard("k");
  await expect.element(approval).toHaveFocus();
});

it("resolving blockers by keyboard keeps focus in the group, then on a thread in view", async () => {
  await using screen = await render(
    <Harness box={{ waiting: numbered("Approval", 12) }} holds={[hold("codex"), hold("claude")]} />,
    { router: "/" },
  );
  // A thread the keyboard visited earlier must not take focus back from the group.
  (screen.getByRole("treeitem", { name: "Approval 5" }).element() as HTMLElement).focus();
  (
    screen.getByRole("button", { name: "Try again: claude (Mac)" }).element() as HTMLElement
  ).focus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(screen.getByRole("button", { name: "Try again: codex (Mac)" }))
    .toHaveFocus();
  await userEvent.keyboard("{Enter}");
  const first = screen.getByRole("treeitem", { name: "Approval 1", exact: true });
  await expect.element(first).toHaveFocus();
  await expect.element(first).toBeInViewport({ ratio: 1 });
});

it("resolving the last blocker in a window too narrow for the box keeps focus on the row above", async () => {
  await using screen = await render(
    <Harness
      list={{ above: ["Approval 1", "Approval 2"], below: ["Later 1"] }}
      holds={[hold("codex")]}
    />,
    { router: "/" },
  );
  (screen.getByRole("button", { name: "Try again: codex (Mac)" }).element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(screen.getByRole("treeitem", { name: "Approval 2", exact: true }))
    .toHaveFocus();
});

it("a blocker that arrives after the user left the group does not take focus", async () => {
  await using screen = await render(
    <>
      <p>Chat text</p>
      <Harness box={{ waiting: ["Approve the command"] }} holds={[hold("codex")]} />
    </>,
    { router: "/" },
  );
  const retry = screen.getByRole("button", { name: "Try again: codex (Mac)" });
  const arrive = async (server: string) => {
    await screen.getByText("Chat text").click();
    expect(document.activeElement).toBe(document.body);
    // Runs the effect that moves focus before the check below, not some time after it.
    flushSync(() => state.add(detected("mcp-needs-auth", server, server)));
    await expect
      .element(screen.getByRole("button", { name: new RegExp(`^Sign in to ${server}`) }))
      .toBeInTheDocument();
    expect(document.activeElement).toBe(document.body);
  };
  (retry.element() as HTMLElement).focus();
  await arrive("linear");
  state.lift(["mcp-needs-auth:linear"]);
  await expect.poll(() => document.querySelectorAll("[data-system-row]").length).toBe(1);
  (retry.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("treeitem", { name: "Approve the command" })).toHaveFocus();
  await arrive("notion");
});

it("a blocker that arrives after a retry that did not help leaves focus where the user went", async () => {
  await using screen = await render(
    <>
      <p>Chat text</p>
      <Harness holds={[hold("codex")]} />
    </>,
    { router: "/" },
  );
  const answer = Promise.withResolvers<void>();
  state.stillLimited = answer.promise;
  const retry = screen.getByRole("button", { name: "Try again: codex (Mac)" });
  (retry.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  // The browser drops focus from the busy button, and it does not come back.
  await expect.element(retry).toBeDisabled();
  await expect.poll(() => document.activeElement).toBe(document.body);
  answer.resolve();
  await expect.element(retry).toBeEnabled();
  await screen.getByText("Chat text").click();
  flushSync(() => state.add(detected("mcp-needs-auth", "linear", "linear")));
  await expect.element(screen.getByRole("button", { name: /^Sign in to linear/ })).toBeVisible();
  expect(document.activeElement).toBe(document.body);
});

it("Tab reaches the finished threads when no thread waits", async () => {
  await using screen = await render(
    <Harness
      box={{ waiting: [], finished: numbered("Finished", 2) }}
      holds={[hold("api", true), hold("codex")]}
    />,
    { router: "/" },
  );
  // The rule counts "Settle all", a button inside this heading, as the heading's own text.
  const isSettleAllHeading = (rule: string, node: string) =>
    rule === "label-content-name-mismatch" &&
    node.includes('data-sidebar-row="needs-you:finished"');
  const violations = (await axeViolations(screen.container)).flatMap(({ id, nodes }) =>
    nodes.filter((node) => !isSettleAllHeading(id, node)).map((node) => `${id}: ${node}`),
  );
  expect(violations).toEqual([]);
  (screen.getByRole("button", { name: "Try again: codex (Mac)" }).element() as HTMLElement).focus();
  await userEvent.keyboard("{Tab}");
  await expect
    .element(screen.getByRole("treeitem", { name: "Finished, not seen (2)" }))
    .toHaveFocus();
  await userEvent.keyboard("j");
  await expect.element(screen.getByRole("treeitem", { name: "Finished 1" })).toHaveFocus();
});

const fakeRows = (names: ReadonlyArray<string>, height: number) =>
  names.map((name) => (
    <li key={name} role="none">
      <div role="treeitem" aria-selected="false" style={{ height }}>
        {name}
      </div>
    </li>
  ));

/** The box in the chat's details column, which caps it at 40% of the chat's height. */
async function renderShortBox(props: {
  readonly height: number;
  readonly answers?: ReadonlyArray<string>;
  readonly answerHeight?: number;
  readonly finished?: ReadonlyArray<string>;
  readonly holds: number;
  /** Puts an account that checks API credit first, so its row carries the cost note. */
  readonly apiCreditAccount?: string;
}) {
  const selection = selectOperatorBlockers({
    threads: [],
    manualSteps: null,
    memoryStarvations: [],
    usageHolds: Array.from({ length: props.holds }, (_, index) =>
      index === 0 && props.apiCreditAccount !== undefined
        ? hold(props.apiCreditAccount, true)
        : hold(`account-${index}`),
    ),
    canRetryHold: () => true,
  });
  const screen = await render(
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        maxHeight: props.height,
        width: "var(--thread-details-panel-width)",
      }}
    >
      <SidebarNeedsYouPanel
        // An approval row: title line, request line and its buttons.
        rows={fakeRows(props.answers ?? [], props.answerHeight ?? 56)}
        laterRows={[]}
        system={<SidebarNeedsYouSystemGroup selection={selection} onSignIn={() => {}} />}
        systemCount={selection.blockers.length}
        finishedRows={fakeRows(props.finished ?? [], 29)}
        onSettleAllFinished={() => {}}
        whileAway={null}
        onCaughtUp={() => {}}
      />
    </div>,
    { router: "/" },
  );
  // The panel's real width; without index.css the variable falls back to the page's width.
  expect(screen.container.querySelector("section")!.getBoundingClientRect().width).toBe(280);
  return screen;
}

const rect = (element: Element) => element.getBoundingClientRect();
const whollyInside = (element: Element, container: Element) =>
  rect(element).top >= rect(container).top - 0.5 &&
  rect(element).bottom <= rect(container).bottom + 0.5;
const box = () => document.querySelector("section")!;
const systemRows = () => [...document.querySelectorAll("[data-system-row]")];
const systemList = () => document.querySelector('[aria-label="Blocked by the system"]')!;
/** The list scrolls its rows; it never squeezes one shorter than its text. */
const expectWholeSystemRows = () => {
  for (const row of systemRows()) expect(row.clientHeight).toBeGreaterThanOrEqual(row.scrollHeight);
};

it("keeps the threads waiting on an answer readable above many System items", async () => {
  await using screen = await renderShortBox({
    height: 330,
    answers: ["First", "Second", "Third", "Fourth"],
    holds: 27,
  });
  const tree = screen.getByRole("tree", { name: "Threads needing you" }).element();
  expect(whollyInside(screen.getByText("First").element(), tree)).toBe(true);
  // The next one starts in view, so the list reads as one to scroll.
  expect(rect(screen.getByText("Second").element()).top).toBeLessThan(rect(tree).bottom);
  // System items keeps its heading, batch action and one whole row, and nothing spills out.
  const toggle = screen.getByRole("button", { name: /^System items/ }).element();
  expect(rect(toggle).top).toBeGreaterThanOrEqual(rect(tree).bottom);
  expect(
    whollyInside(
      screen.getByRole("button", { name: "Retry all 27 held accounts" }).element(),
      box(),
    ),
  ).toBe(true);
  expect(whollyInside(systemRows()[0]!, systemList())).toBe(true);
  expectWholeSystemRows();
  expect(box().scrollHeight).toBeLessThanOrEqual(box().clientHeight + 0.5);
  // Collapsed, the group still shows its heading in full.
  await screen.getByRole("button", { name: /^System items/ }).click();
  expect(whollyInside(toggle, box())).toBe(true);
  expect(box().scrollHeight).toBeLessThanOrEqual(box().clientHeight + 0.5);
});

it("at laptop height shows a whole approval with every other group present", async () => {
  // 40% of an 850px window, and an approval row as the app draws it.
  await using screen = await renderShortBox({
    height: 317,
    answers: ["First", "Second"],
    answerHeight: 78,
    finished: Array.from({ length: 12 }, (_, index) => `Finished ${index}`),
    holds: 6,
  });
  const tree = screen.getByRole("tree", { name: "Threads needing you" }).element();
  expect(whollyInside(screen.getByText("First").element(), tree)).toBe(true);
  expect(whollyInside(systemRows()[0]!, systemList())).toBe(true);
  expect(box().scrollHeight).toBeLessThanOrEqual(box().clientHeight + 0.5);
});

it("threads waiting on an answer keep their full height while System items can still give way", async () => {
  await using screen = await renderShortBox({
    height: 340,
    answers: ["First", "Second"],
    holds: 3,
  });
  const tree = screen.getByRole("tree", { name: "Threads needing you" }).element();
  expect(tree.scrollHeight).toBeLessThanOrEqual(tree.clientHeight);
  expect(rect(systemList()).height).toBeGreaterThan(44);
});

it("in a very short box keeps a thread's title and one whole system row, scrolling the rest", async () => {
  await using screen = await renderShortBox({
    height: 250,
    answers: ["First", "Second"],
    holds: 3,
    apiCreditAccount: "A company account that pays for API credits",
  });
  const tree = screen.getByRole("tree", { name: "Threads needing you" }).element();
  // The first approval's title line (its top 32px) stays in view.
  expect(rect(tree).height).toBeGreaterThanOrEqual(32);
  expect(rect(screen.getByText("First").element()).top).toBeGreaterThanOrEqual(
    rect(tree).top - 0.5,
  );
  // A row with the API-credit cost note runs taller than the list's floor, but its icon, Check
  // and the note that the click can bill sit in the part that shows.
  const [first] = systemRows();
  expect(whollyInside(first!.querySelector("svg")!, systemList())).toBe(true);
  expect(whollyInside(first!.querySelector("button")!, systemList())).toBe(true);
  expect(whollyInside(screen.getByText("The check may be billed").element(), systemList())).toBe(
    true,
  );
  expectWholeSystemRows();
  expect(box().scrollHeight).toBeLessThanOrEqual(box().clientHeight + 0.5);
});

it.each([
  { answers: [], height: 330 },
  { answers: ["First"], height: 420 },
])("finished threads give way to System items with answers $answers", async (short) => {
  await using screen = await renderShortBox({
    ...short,
    finished: Array.from({ length: 30 }, (_, index) => `Finished ${index}`),
    holds: 3,
  });
  await expect.element(screen.getByText("Finished 0")).toBeInTheDocument();
  expect(systemRows()).toHaveLength(3);
  for (const row of systemRows()) expect(whollyInside(row, systemList())).toBe(true);
  expectWholeSystemRows();
  expect(box().scrollHeight).toBeLessThanOrEqual(box().clientHeight + 0.5);
});

it("opens the right chat from a single collapsed repair cause", async () => {
  const onOpen = vi.fn();
  const threads = ["first", "second"].map((title) => ({
    id: title as ThreadId,
    title,
    environmentId,
  }));
  await using screen = await render(
    <AutomationRepairRows
      groups={[{ key: "failure", reason: "failed", detail: "Timed out", threads }]}
      onOpen={onOpen}
    />,
  );
  const row = screen.getByText("Timed out · 2 chats");
  await expect.element(row).toBeVisible();
  expect(screen.container.querySelector("details")?.open).toBe(false);
  await row.click();
  await screen.getByRole("button", { name: "second" }).click();
  expect(onOpen).toHaveBeenCalledWith({ threadId: "second", environmentId });
  expect(await axeViolations(screen.container)).toEqual([]);
});
