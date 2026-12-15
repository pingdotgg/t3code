import * as Result from "effect/Result";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { FactoryView } from "./FactoryPage";
import fixture from "./fixtures/factory-status.synthetic.json";
import { PANELS } from "./panels/registry";
import type { FactoryReading } from "./state";
import { decodeFactoryStatus } from "./types";

const synthetic = Result.getOrThrowWith(
  decodeFactoryStatus(JSON.stringify(fixture)),
  (paths) => new Error(`Fixture does not fit: ${paths.join(", ")}`),
);
const NOW = synthetic.capturedAt + 60_000;

const HEADINGS = [
  "Needs you",
  "Foreman",
  "Jobs",
  "Crews",
  "Team",
  "Routing",
  "Reviews and gates",
  "PRs and merges",
  "Bake-offs",
  "Spec chat",
  "Projects",
  "Macs",
] as const;

const READINGS: ReadonlyArray<readonly [string, FactoryReading, string]> = [
  ["waiting", { state: "waiting" }, "Status not read yet"],
  ["empty", { state: "empty" }, "Status not read yet"],
  ["failed", { state: "failed" }, "Status could not be read"],
  ["unreadable", { state: "unreadable", paths: ["sources.agents"] }, "Status could not be read"],
  ["ready", { state: "ready", status: synthetic, refreshFailed: false }, "Status last read"],
];

describe("Factory page", () => {
  it.each(READINGS)(
    "shows the hero and all twelve panels when the reading is %s",
    async (_name, reading, line) => {
      await using screen = await render(
        <FactoryView reading={reading} refresh={vi.fn()} now={NOW} />,
      );
      expect(PANELS).toHaveLength(HEADINGS.length);
      for (const heading of HEADINGS) {
        await expect
          .element(screen.getByRole("heading", { level: 2, name: heading, exact: true }).first())
          .toBeVisible();
      }
      await expect
        .element(screen.getByRole("status").getByText(new RegExp(`^${line}`)))
        .toBeVisible();
    },
  );

  it("never points at Labs or Workflows", async () => {
    await using screen = await render(
      <FactoryView reading={{ state: "empty" }} refresh={vi.fn()} now={NOW} />,
    );
    expect(screen.container.textContent).not.toMatch(/labs|workflow/i);
    expect(screen.container.querySelector("a[href*='labs'], a[href*='workflows']")).toBeNull();
  });

  it("gives each panel its own empty words, not the error words", async () => {
    await using screen = await render(
      <FactoryView reading={{ state: "empty" }} refresh={vi.fn()} now={NOW} />,
    );
    await expect
      .element(screen.getByText("No jobs yet. Jobs appear here when the Foreman delegates work."))
      .toBeVisible();
    expect(screen.container.textContent).not.toContain("could not be read");
    expect(screen.container.querySelector("#jobs")?.textContent).not.toContain("Stale");
  });

  it("offers Retry when the status could not be read, and Retry asks again", async () => {
    const refresh = vi.fn();
    await using screen = await render(
      <FactoryView reading={{ state: "failed" }} refresh={refresh} now={NOW} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("keeps the panels and flags a reading that is out of date", async () => {
    await using screen = await render(
      <FactoryView
        reading={{ state: "ready", status: synthetic, refreshFailed: true }}
        refresh={vi.fn()}
        now={synthetic.capturedAt + 3 * 60 * 60_000}
      />,
    );
    await expect.element(screen.getByText(/Out of date/)).toBeVisible();
    await expect.element(screen.getByText("This Mac did not answer just now.")).toBeVisible();
    await expect
      .element(screen.getByRole("heading", { level: 2, name: "Jobs", exact: true }))
      .toBeVisible();
  });
});
