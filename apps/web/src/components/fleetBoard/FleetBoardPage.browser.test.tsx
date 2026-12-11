import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import type { Thread } from "../../types";
import { SidebarProvider } from "../ui/sidebar";
import { FleetBoardPage } from "./FleetBoardPage";

const NOW = Date.parse("2026-12-02T12:00:00.000Z");
const S1 = EnvironmentId.make("box-s1");
const A2 = EnvironmentId.make("box-a2");

const harness = vi.hoisted(() => ({
  threads: [] as ReadonlyArray<Thread>,
  interruptTurn: vi.fn(async (_value: unknown) => ({ _tag: "Success" as const, value: undefined })),
  settleThread: vi.fn(async (_ref: unknown) => ({ _tag: "Success" as const, value: undefined })),
  archiveThread: vi.fn(async (_ref: unknown) => ({ _tag: "Success" as const, value: undefined })),
}));
vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useProjects: () => [],
  useVisibleThreadShells: () => harness.threads,
}));
vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      { environmentId: "box-s1", label: "s1-max" },
      { environmentId: "box-a2", label: "ms-a2" },
    ],
  }),
  useConnectedEnvironmentIds: () => ["box-s1", "box-a2"],
}));
vi.mock("../../hooks/useNowMinute", () => ({ useNowMinute: () => "2026-12-02T12:00" }));
vi.mock("../../state/use-orchestration-command", async (original) => ({
  ...(await original<typeof import("../../state/use-orchestration-command")>()),
  useOrchestrationCommand: () => harness.interruptTurn,
}));
vi.mock("../../hooks/useThreadActions", () => ({
  useThreadActions: () => ({
    settleThread: harness.settleThread,
    archiveThread: harness.archiveThread,
  }),
}));

const minutesAgo = (minutes: number) => DateTime.makeUnsafe(NOW - minutes * 60_000);

function thread(
  id: string,
  source: Partial<Thread["source"]> = {},
  overrides: Partial<Thread> = {},
): Thread {
  const base = makeThreadFixture({
    environmentId: S1,
    id: ThreadId.make(id),
    title: id,
    ...overrides,
  });
  return { ...base, source: { ...base.source, title: id, updatedAt: minutesAgo(1), ...source } };
}

function working(
  id: string,
  source: Partial<Thread["source"]> = {},
  overrides: Partial<Thread> = {},
) {
  return thread(
    id,
    { status: "running", activityRunStatus: "running", ...source },
    {
      runtime: {
        status: "running",
        activeRunId: RunId.make(`${id}-run`),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: null,
        updatedAt: "2026-12-02T11:00:00.000Z",
      },
      ...overrides,
    },
  );
}

function setup() {
  localStorage.removeItem("t3code.fleetBoardMode");
  harness.interruptTurn.mockClear();
  harness.settleThread.mockClear();
  harness.archiveThread.mockClear();
  harness.threads = [
    working("Frozen deploy", { updatedAt: minutesAgo(45) }),
    thread("Lead", { status: "waiting", activityRunStatus: "waiting" }),
    working(
      "Stuck helper",
      { updatedAt: minutesAgo(40) },
      {
        lineage: {
          rootThreadId: ThreadId.make("Lead"),
          parentThreadId: ThreadId.make("Lead"),
          relationshipToParent: "subagent",
        },
      },
    ),
    thread("Broken build", { status: "failed" }),
    ...["One", "Two", "Three", "Four", "Five", "Six"].map((name) => working(`Coding ${name}`)),
    working("Remote work", {}, { environmentId: A2 }),
    thread("Quiet"),
  ];
}

function railRow(title: string) {
  const row = [...document.querySelectorAll<HTMLElement>("[data-fleet-attention]")].find(
    (element) => element.textContent?.includes(title),
  );
  if (row === undefined) throw new Error(`No Needs you row for ${title}`);
  return page.elementLocator(row);
}

function columnCards(column: string) {
  return document.querySelectorAll(`[data-fleet-column="${column}"] [data-fleet-card]`).length;
}

it("puts hanging and failed threads in Needs you and stops, settles and opens them", async () => {
  setup();
  await using screen = await render(
    <SidebarProvider>
      <FleetBoardPage />
    </SidebarProvider>,
    { router: "/board" },
  );

  await expect.element(page.getByText("Working, but silent for 45m")).toBeVisible();
  await expect.element(page.getByText("Subagent Stuck helper silent for 40m")).toBeVisible();
  await expect.element(page.getByText("The run failed")).toBeVisible();
  // The inspector opens on the most urgent thread and says why.
  await expect
    .element(page.getByText(/Possibly hanging: working, but nothing has happened for/))
    .toBeVisible();

  // Seven coding threads: four shown above the fold, the rest behind "+3 more".
  expect(columnCards("working")).toBe(4);
  await page.getByRole("button", { name: "+ 3 more" }).click();
  await vi.waitFor(() => expect(columnCards("working")).toBe(7));

  await railRow("Frozen deploy").getByRole("button", { name: "Stop", exact: true }).click();
  expect(harness.interruptTurn).toHaveBeenCalledWith({
    environmentId: S1,
    input: { threadId: ThreadId.make("Frozen deploy") },
  });

  await railRow("Broken build").getByRole("button", { name: "Settle" }).click();
  expect(harness.settleThread).toHaveBeenCalledWith(
    scopeThreadRef(S1, ThreadId.make("Broken build")),
  );

  await railRow("Lead").getByRole("button", { name: "Open subagent" }).click();
  await vi.waitFor(() =>
    expect(screen.router!.state.location.pathname).toBe(`/${S1}/Stuck helper`),
  );
});

it("switches between Hybrid, Kanban and Table, and filters by box and by hanging", async () => {
  setup();
  await using _screen = await render(
    <SidebarProvider>
      <FleetBoardPage />
    </SidebarProvider>,
    { router: "/board" },
  );
  await expect.element(page.getByText("Working, but silent for 45m")).toBeVisible();
  expect(document.querySelectorAll("[data-fleet-column]")).toHaveLength(4);

  await page.getByRole("button", { name: "Kanban", exact: true }).click();
  await vi.waitFor(() => expect(document.querySelectorAll("[data-fleet-column]")).toHaveLength(5));
  expect(document.querySelector("[data-fleet-needs-you]")).toBeNull();
  expect(columnCards("needs_you")).toBe(3);
  expect(localStorage.getItem("t3code.fleetBoardMode")).toContain("kanban");

  await page.getByRole("button", { name: "Table", exact: true }).click();
  await vi.waitFor(() => expect(document.querySelectorAll("[data-fleet-row]")).toHaveLength(8));
  expect(document.querySelector("[data-fleet-needs-you]")).not.toBeNull();

  await page.getByRole("button", { name: "ms-a2", exact: true }).click();
  await vi.waitFor(() => expect(document.querySelectorAll("[data-fleet-row]")).toHaveLength(1));
  await expect.element(page.getByText("Remote work").first()).toBeVisible();

  await page.getByRole("button", { name: /^Hanging/ }).click();
  await vi.waitFor(() =>
    expect(document.querySelectorAll("[data-fleet-attention]")).toHaveLength(2),
  );
  expect(document.querySelectorAll("[data-fleet-row]")).toHaveLength(0);
});
