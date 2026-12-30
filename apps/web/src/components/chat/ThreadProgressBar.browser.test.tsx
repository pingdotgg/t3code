import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProgressLaneSnapshot, ProgressTaskSnapshot } from "@t3tools/contracts/progress";
import { rollupProgressTask } from "@t3tools/shared/progressReporter";
import { expect, it } from "vite-plus/test";
import "~/index.css";
import { render } from "../../../test/render";
import { ProgressOverview } from "./ThreadProgressBar";

function lane(
  label: string,
  detail: string,
  percent: number,
  etaSeconds: number,
  rate: number,
  cpuPercent: number,
  ram: number,
): ProgressLaneSnapshot {
  return {
    id: label,
    label,
    detail,
    percent,
    etaSeconds,
    rate,
    rateUnit: "targets",
    state: "normal",
    current: null,
    total: null,
    unit: null,
    resources: { cpuPercent, memoryBytes: ram * 1024 ** 3 },
    startedAt: "",
    updatedAt: "",
  };
}

function build(
  id: string,
  label: string,
  lanes: ProgressLaneSnapshot[],
  disk: number,
  peak: number,
  procs: number,
  threads: number,
): ProgressTaskSnapshot {
  const task = rollupProgressTask({
    id,
    label,
    threadId: "thread",
    terminalId: null,
    detail: null,
    percent: null,
    state: "normal",
    current: null,
    total: null,
    unit: null,
    etaSeconds: null,
    lanes,
    source: "http",
    startedAt: "",
    updatedAt: "",
  });
  return {
    ...task,
    rate: lanes.reduce((sum, item) => sum + (item.rate ?? 0), 0),
    rateUnit: "targets",
    resources: {
      ...task.resources,
      diskReadBytesPerSec: disk * 1024 ** 2,
      peakMemoryBytes: peak * 1024 ** 3,
      processCount: procs,
      threadCount: threads,
    },
  };
}

it("expands the summary into all builds and lanes with rates, ETAs and resources", async () => {
  const tasks = [
    build(
      "a",
      "oneios-tool · Android ROM",
      [
        lane("Kernel", "Linking vmlinux", 84, 125, 24, 16, 3.2),
        lane("System", "Compiling framework", 62, 520, 18, 18, 4.6),
        lane("Vendor", "Packaging images", 70, 252, 12, 10, 1.8),
      ],
      420,
      11.2,
      32,
      148,
    ),
    build(
      "b",
      "AK Code Release",
      [
        lane("macOS arm64", "Signing app bundle", 78, 145, 16, 8, 1.9),
        lane("Android Nitro", "Building native modules", 50, 410, 9, 12, 2.7),
      ],
      185,
      5.6,
      18,
      92,
    ),
  ];
  const environmentId = EnvironmentId.make("test");
  await using screen = await render(
    <ProgressOverview tasks={tasks} environmentId={environmentId} threadId="thread" />,
  );
  const toggle = screen.getByRole("button", {
    name: /2 builds · 5 lanes · 68% · ETA 8m 40s · 64% CPU · 14.2 GB RAM/,
  });
  await expect.element(toggle.getByText("oneios-tool · Android ROM")).toBeVisible();
  await expect.element(toggle.getByText("AK Code Release")).toBeVisible();
  await toggle.click();
  await expect.element(screen.getByRole("progressbar", { name: "Kernel" })).toBeVisible();
  expect(screen.container.querySelectorAll('[role="progressbar"]')).toHaveLength(7);
  await expect.element(screen.getByText("24 targets/s")).toBeVisible();
  await expect.element(screen.getByText("Disk I/O 420 MB/s")).toBeVisible();
  await expect.element(screen.getByText("3.2 GB RAM")).toBeVisible();
  await expect.element(screen.getByText("ETA 2m 5s")).toBeVisible();
  await screen.getByRole("button", { name: "Collapse lanes for AK Code Release" }).click();
  await expect
    .element(screen.getByRole("progressbar", { name: "Android Nitro" }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByRole("progressbar", { name: "Kernel" })).toBeVisible();
  await screen.getByRole("button", { name: "Expand lanes for AK Code Release" }).click();
  await expect.element(screen.getByRole("progressbar", { name: "Android Nitro" })).toBeVisible();
  await toggle.click();
  await expect.element(screen.getByRole("progressbar", { name: "Kernel" })).not.toBeInTheDocument();
  await screen.rerender(
    <ProgressOverview tasks={tasks.slice(0, 1)} environmentId={environmentId} threadId="thread" />,
  );
  const single = screen.getByRole("button", { name: /oneios-tool · Android ROM · 3 lanes/ });
  await expect.element(single).toHaveAttribute("aria-expanded", "false");
  await single.click();
  // Expanding a single build opens its lanes directly without duplicating its header or bar.
  expect(screen.container.querySelectorAll('[role="progressbar"]')).toHaveLength(3);
  await expect
    .element(screen.getByRole("progressbar", { name: "Kernel" }))
    .toHaveAttribute("aria-valuenow", "84");

  const task = tasks[0]!;
  await screen.rerender(
    <ProgressOverview
      tasks={[
        {
          ...task,
          lanes: [
            { ...task.lanes[0]!, state: "completed" },
            { ...task.lanes[1]!, state: "paused" },
            task.lanes[2]!,
          ],
        },
      ]}
      environmentId={environmentId}
      threadId="thread"
    />,
  );
  expect(
    [...screen.container.querySelectorAll('[role="progressbar"]')]
      .map((el) => el.getAttribute("aria-label"))
      .slice(-2),
  ).toEqual(["Vendor", "System"]);
  await expect.element(screen.getByText("Kernel")).not.toBeInTheDocument();
  const completed = screen.getByRole("button", { name: "Completed (1)" });
  await completed.click();
  await expect.element(screen.getByText("Kernel")).toBeVisible();
  await completed.click();
  await expect.element(screen.getByText("Kernel")).not.toBeInTheDocument();
  await screen.rerender(<ProgressOverview tasks={tasks} environmentId={environmentId} />);
  await expect
    .element(screen.getByRole("link", { name: "Open thread for AK Code Release" }))
    .toHaveAttribute("href", "/test/thread");
});

it("applies transfer defaults, keeps per-file overrides, and lets the user reset them", async () => {
  const task: ProgressTaskSnapshot = {
    ...build("release", "Release assets", [], 5, 1, 1, 1),
    kind: "download",
    transferTarget: "cdn.example.com",
    ui: { presentation: "expanded", showSpeed: false, showResources: false, showEta: false },
    current: 1024,
    total: 2048,
    unit: "B",
    rate: 512,
    rateUnit: "B/s",
    etaSeconds: 2,
    lanes: [
      {
        ...lane("app.zip", "Resuming", 50, 2, 512, 12, 1),
        ui: { showEta: true },
        rateUnit: "B/s",
      },
    ],
  };
  const view = (
    <ProgressOverview tasks={[task]} environmentId={EnvironmentId.make("test")} threadId="thread" />
  );
  await using screen = await render(view);
  const summary = screen.getByRole("button", { name: /Download · Release assets/ });
  await expect.element(summary).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("cdn.example.com")).toBeVisible();
  await expect.element(screen.getByText("1.0 KB / 2.0 KB")).toBeVisible();
  await expect.element(screen.getByText("ETA 2s")).toBeVisible();
  expect(screen.container.textContent).not.toMatch(/CPU|RAM|512 B\/s/);
  await screen.getByRole("button", { name: "Transfer display" }).click();
  await screen.getByRole("menuitemcheckbox", { name: "Speed" }).click();
  await expect.element(screen.getByText(/1.0 KB \/ 2.0 KB · 512 B\/s/)).toBeVisible();
  await screen.getByRole("menuitem", { name: "Reset to defaults" }).click();
  await expect.element(screen.getByText("1.0 KB / 2.0 KB")).toBeVisible();
  await summary.click();
  await screen.rerender(view);
  await expect.element(summary).toHaveAttribute("aria-expanded", "false");
});
