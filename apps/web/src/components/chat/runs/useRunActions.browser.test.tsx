import { RegistryContext } from "@effect/atom-react";
import type { RunStatus } from "@t3tools/client-runtime/runs/presentation";
import {
  EnvironmentId,
  PluginCardError,
  ThreadId,
  type PluginLiveInitiative,
  type PluginLiveState,
  type PluginRun,
  type PluginRunRoleState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import * as pluginCardsRpc from "~/rpc/pluginCards";
import { act, render } from "../../../../test/render";
import { useRunActions } from "./useRunActions";

const rpc = vi.hoisted(() => ({
  closePair: vi.fn<(input: unknown) => unknown>(),
  closeInitiative: vi.fn<(input: unknown) => unknown>(),
}));

vi.mock(import("~/rpc/pluginCards"), { spy: true });
vi.mock(import("~/rpc/runs"), async (importOriginal) => {
  const original = await importOriginal();
  const { Atom: AtomApi } = await import("effect/reactivity");
  return {
    ...original,
    runsAtoms: {
      ...original.runsAtoms,
      closePair: {
        label: "closePair",
        run: (_registry: unknown, input: unknown) => rpc.closePair(input),
        permissionAtom: () => AtomApi.make(true),
      },
      closeInitiative: {
        label: "closeInitiative",
        run: (_registry: unknown, input: unknown) => rpc.closeInitiative(input),
        permissionAtom: () => AtomApi.make(true),
      },
    },
  } as unknown as typeof original;
});

class SocketDropped extends Schema.TaggedError<SocketDropped>()("SocketDropped", {}) {}

const at = "2026-11-28T12:00:00.000Z";
const slug = "checkout";
const checkoutDir = "/work/checkout";
let environmentCount = 0;

const role = (name: "driver" | "supervisor"): PluginRunRoleState => ({
  role: name,
  sessionId: `${name}-session`,
  threadId: ThreadId.make(`${name}-thread`),
  incarnation: 1,
  incarnations: 1,
  threadIds: [ThreadId.make(`${name}-thread`)],
  model: null,
  name: null,
  paneId: "%1",
  attachCommand: null,
});

const run: PluginRun = {
  slug,
  dir: "/work/checkout-run",
  state: "running",
  stateReason: null,
  stateAt: null,
  admission: "open",
  done: false,
  needsPersonCount: 0,
  flags: [],
  flagsAt: null,
  lastCheckIn: null,
  spend: { usd: null, ceilingUsd: null, state: "unknown", asOf: null },
  roles: { driver: role("driver"), supervisor: role("supervisor") },
  messages: [],
  updatedAt: at,
  closedAt: null,
};

const status: RunStatus = {
  kind: "running",
  flagCount: 0,
  resumesAt: null,
  lastSeenAt: null,
  stale: false,
};

type PartStatus = PluginLiveInitiative["parts"][number]["status"];

function initiative(
  parts: ReadonlyArray<PartStatus>,
  overrides: Partial<PluginLiveInitiative> = {},
): PluginLiveInitiative {
  return {
    slug,
    title: "Checkout rewrite",
    closed: false,
    wave: { current: 1, total: 1, partsSettled: 0, partsTotal: parts.length },
    settled: { count: 0, total: parts.length },
    running: 0,
    openDecisions: 0,
    spend: { usd: null, state: "unknown" },
    orchestratorThreadId: null,
    asOf: at,
    parts: parts.map((partStatus, index) => ({
      id: `part-${index}`,
      title: null,
      wave: 1,
      status: partStatus,
      threadIds: [],
    })),
    checkout: checkoutDir,
    ...overrides,
  };
}

function liveState(initiatives: ReadonlyArray<PluginLiveInitiative>): PluginLiveState {
  return {
    asOf: at,
    initiatives,
    children: [],
    decisions: [],
    waitingThreadIds: [],
  };
}

function setup(live: AsyncResult.AsyncResult<PluginLiveState>) {
  const stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  const liveAtom = Atom.make(live);
  stack.use(vi.spyOn(pluginCardsRpc, "pluginLiveStateAtomFamily").mockReturnValue(liveAtom));
  rpc.closePair.mockReset();
  rpc.closeInitiative.mockReset();
  rpc.closeInitiative.mockReturnValue(
    Effect.succeed({ slug, outcome: "unverified", closedAt: at }),
  );
  return {
    registry,
    environmentId: EnvironmentId.make(`run-actions-${++environmentCount}`),
    [Symbol.dispose]: () => stack.dispose(),
  };
}

function Harness({ environmentId }: { environmentId: EnvironmentId }) {
  const { perform, dialogs } = useRunActions({ environmentId, run, status });
  return (
    <>
      <button type="button" onClick={() => perform("close-pair")}>
        open close pair
      </button>
      {dialogs}
    </>
  );
}

async function openCloseDialog(env: ReturnType<typeof setup>) {
  const screen = await render(
    <RegistryContext.Provider value={env.registry}>
      <Harness environmentId={env.environmentId} />
    </RegistryContext.Provider>,
  );
  await screen.getByRole("button", { name: "open close pair" }).click();
  await expect.element(page.getByText("Close this pair?")).toBeVisible();
  return screen;
}

const checkbox = () => page.getByRole("checkbox", { name: "Also close the initiative" });
const closePairButton = () => page.getByRole("button", { name: "Close pair", exact: true });
const initiativeTitle = () => page.getByText("Close Checkout rewrite?");
const initiativeCommand = () =>
  page.getByText("dp initiative close", { exact: false }).first().element().textContent;

const allMerged = AsyncResult.success(liveState([initiative(["merged", "merged"])]));

it("offers the option unchecked, with its warning, when every part is merged and the initiative is open", async () => {
  using env = setup(allMerged);
  await using _screen = await openCloseDialog(env);

  await expect.element(checkbox()).toBeVisible();
  await expect.element(checkbox()).not.toBeChecked();
  await expect
    .element(
      page.getByText("The next step asks for the outcome. Closing an initiative can't be undone."),
    )
    .toBeVisible();
});

it.each<[string, AsyncResult.AsyncResult<PluginLiveState>]>([
  ["a part is not merged", AsyncResult.success(liveState([initiative(["merged", "mr-open"])]))],
  ["the only part is running", AsyncResult.success(liveState([initiative(["running"])]))],
  ["the initiative has no parts", AsyncResult.success(liveState([initiative([])]))],
  [
    "the initiative is already closed",
    AsyncResult.success(liveState([initiative(["merged"], { closed: true })])),
  ],
  ["the live state is still loading", AsyncResult.initial()],
  ["the live state is empty", AsyncResult.success(liveState([]))],
  [
    "the live state lacks the run's initiative",
    AsyncResult.success(liveState([initiative(["merged"], { slug: "another-initiative" })])),
  ],
])("closes only the pair and never opens the initiative dialog when %s", async (_name, live) => {
  using env = setup(live);
  rpc.closePair.mockReturnValue(Effect.succeed({ state: "closed" }));
  await using _screen = await openCloseDialog(env);

  expect(checkbox().query()).toBeNull();

  await closePairButton().click();

  await expect.poll(() => rpc.closePair.mock.calls.length).toBe(1);
  expect(rpc.closePair.mock.calls[0]?.[0]).toMatchObject({ input: { slug, abandon: false } });
  await expect.element(page.getByText("Close this pair?")).not.toBeInTheDocument();
  expect(initiativeTitle().query()).toBeNull();
  expect(rpc.closeInitiative).not.toHaveBeenCalled();
});

it.each([["closed"], ["closing"]] as const)(
  "replaces the pair dialog with the initiative dialog, Unverified suggested and without a pair step, once the pair is %s",
  async (state) => {
    using env = setup(allMerged);
    rpc.closePair.mockReturnValue(Effect.succeed({ state }));
    await using _screen = await openCloseDialog(env);

    await checkbox().click();
    await expect.element(checkbox()).toBeChecked();
    await closePairButton().click();

    await expect.element(initiativeTitle()).toBeVisible();
    await expect.element(page.getByText("Close this pair?")).not.toBeInTheDocument();
    await expect.element(page.getByRole("radio", { name: "Unverified" })).toBeChecked();
    await expect
      .element(page.getByRole("radio", { name: "Verified", exact: true }))
      .not.toBeChecked();
    await expect.element(page.getByText("This command will run")).toBeVisible();
    expect(initiativeCommand()).toContain("dp initiative close checkout");
    expect(initiativeCommand()).toContain("--unverified");
    expect(initiativeCommand()).toContain(checkoutDir);
    expect(initiativeCommand()).not.toContain("dp pair close");
    expect(rpc.closePair).toHaveBeenCalledTimes(1);
    expect(rpc.closeInitiative).not.toHaveBeenCalled();
  },
);

it("closes the initiative only on the second dialog's own confirm, in the unverified outcome and its checkout", async () => {
  using env = setup(allMerged);
  rpc.closePair.mockReturnValue(Effect.succeed({ state: "closed" }));
  await using _screen = await openCloseDialog(env);

  await checkbox().click();
  await closePairButton().click();
  await expect.element(initiativeTitle()).toBeVisible();
  expect(rpc.closeInitiative).not.toHaveBeenCalled();

  await page.getByRole("textbox").fill("shipped without a review");
  await page.getByRole("button", { name: "Close initiative", exact: true }).click();

  await expect.poll(() => rpc.closeInitiative.mock.calls.length).toBe(1);
  expect(rpc.closeInitiative.mock.calls[0]?.[0]).toMatchObject({
    input: { slug, outcome: "unverified", note: "shipped without a review", dir: checkoutDir },
  });
  expect(rpc.closePair).toHaveBeenCalledTimes(1);
});

it("passes no checkout to the initiative dialog when the live initiative has none", async () => {
  using env = setup(AsyncResult.success(liveState([initiative(["merged"], { checkout: null })])));
  rpc.closePair.mockReturnValue(Effect.succeed({ state: "closed" }));
  await using _screen = await openCloseDialog(env);

  await checkbox().click();
  await closePairButton().click();
  await expect.element(initiativeTitle()).toBeVisible();

  await page.getByRole("textbox").fill("done");
  await page.getByRole("button", { name: "Close initiative", exact: true }).click();

  await expect.poll(() => rpc.closeInitiative.mock.calls.length).toBe(1);
  expect(rpc.closeInitiative.mock.calls[0]?.[0]).toMatchObject({ input: { slug, dir: null } });
});

it("closes only the pair when the option stays unchecked", async () => {
  using env = setup(allMerged);
  rpc.closePair.mockReturnValue(Effect.succeed({ state: "closed" }));
  await using _screen = await openCloseDialog(env);

  await closePairButton().click();

  await expect.poll(() => rpc.closePair.mock.calls.length).toBe(1);
  await expect.element(page.getByText("Close this pair?")).not.toBeInTheDocument();
  expect(initiativeTitle().query()).toBeNull();
  expect(rpc.closeInitiative).not.toHaveBeenCalled();
});

it("disables the option while the pair close is pending", async () => {
  using env = setup(allMerged);
  const gate = Promise.withResolvers<{ state: "closed" }>();
  rpc.closePair.mockReturnValue(Effect.promise(() => gate.promise));
  await using _screen = await openCloseDialog(env);

  await checkbox().click();
  await closePairButton().click();

  await expect.element(checkbox()).toHaveAttribute("aria-disabled", "true");
  await expect.element(checkbox()).toBeChecked();

  await act(async () => gate.resolve({ state: "closed" }));
  await expect.element(initiativeTitle()).toBeVisible();
});

it.each<[string, Effect.Effect<never, PluginCardError | SocketDropped>]>([
  [
    "the pair close fails",
    Effect.fail(new PluginCardError({ reason: "dp-failed", detail: "dp exploded" })),
  ],
  ["the pair close is refused", Effect.fail(new PluginCardError({ reason: "pair-close-refused" }))],
  ["the pair close outcome is unknown", Effect.fail(new SocketDropped())],
])(
  "keeps the initiative dialog closed and the pair dialog open when %s",
  async (_name, failure) => {
    using env = setup(allMerged);
    rpc.closePair.mockReturnValue(failure);
    await using _screen = await openCloseDialog(env);

    await checkbox().click();
    await closePairButton().click();

    await expect.element(page.getByRole("alert")).toBeVisible();
    await expect.element(page.getByText("Close this pair?")).toBeVisible();
    expect(initiativeTitle().query()).toBeNull();
    expect(rpc.closeInitiative).not.toHaveBeenCalled();
  },
);

it("falls back to abandon without the option, and does not open the initiative dialog after the abandon", async () => {
  using env = setup(allMerged);
  rpc.closePair
    .mockReturnValueOnce(
      Effect.fail(new PluginCardError({ reason: "pair-incomplete", detail: "part b unfinished" })),
    )
    .mockReturnValueOnce(Effect.succeed({ state: "closed" }));
  await using _screen = await openCloseDialog(env);

  await checkbox().click();
  await expect.element(checkbox()).toBeChecked();
  await closePairButton().click();

  await expect.element(page.getByText("Abandon this pair?")).toBeVisible();
  await expect.element(page.getByText("part b unfinished")).toBeVisible();
  expect(checkbox().query()).toBeNull();
  expect(initiativeTitle().query()).toBeNull();

  await page.getByRole("textbox").fill("not shipping");
  await page.getByRole("button", { name: "Abandon pair", exact: true }).click();

  await expect.poll(() => rpc.closePair.mock.calls.length).toBe(2);
  expect(rpc.closePair.mock.calls[1]?.[0]).toMatchObject({
    input: { slug, abandon: true, reason: "not shipping" },
  });
  await expect.element(page.getByText("Abandon this pair?")).not.toBeInTheDocument();
  expect(initiativeTitle().query()).toBeNull();
  expect(rpc.closeInitiative).not.toHaveBeenCalled();
});
