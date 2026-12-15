import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { emptyStatus } from "../emptyStatus";
import fixture from "../fixtures/factory-status.synthetic.json";
import { decodeFactoryStatus, type FactoryStatus } from "../types";
import { PANELS } from "./registry";

const NOW = Date.UTC(2026, 11, 15, 16, 0, 0);
const synthetic = Result.getOrThrowWith(
  decodeFactoryStatus(JSON.stringify(fixture)),
  (paths) => new Error(`Fixture does not fit: ${paths.join(", ")}`),
);

const HEADINGS = {
  "needs-you": "Needs you",
  foreman: "Foreman",
  jobs: "Jobs",
  crews: "Crews",
  team: "Team",
  routing: "Routing",
  gates: "Reviews and gates",
  "pull-requests": "PRs and merges",
  bakeoffs: "Bake-offs",
  "spec-chat": "Spec chat",
  projects: "Projects",
  macs: "Macs",
} as const;

const ok = { ok: true, at: NOW, errorCategory: null } as const;
const everyListEmpty: FactoryStatus = {
  ...emptyStatus,
  capturedAt: NOW,
  sources: { agents: ok, workers: ok, runs: ok, crews: ok, pullRequests: ok },
  foremen: [],
  seats: [],
  migrations: [],
  needsYou: [],
  bakeOffs: [],
  specs: [],
  macs: [],
  otherMacs: [],
};
const aSourceFailed: FactoryStatus = {
  ...synthetic,
  sources: { ...synthetic.sources, workers: { ok: false, at: NOW, errorCategory: "failed" } },
  projects: synthetic.projects.map((project) => ({
    ...project,
    source: { ok: false, at: NOW, errorCategory: "timeout" },
  })),
};

const CASES: ReadonlyArray<readonly [string, FactoryStatus]> = [
  ["the empty status", emptyStatus],
  ["the synthetic fixture", synthetic],
  ["a document with every list empty", everyListEmpty],
  ["a document with a source marked failed", aSourceFailed],
];

describe("every panel renders", () => {
  it("names the twelve panels of the spec in order", () => {
    expect(PANELS.map(({ id }) => id)).toEqual(Object.keys(HEADINGS));
  });

  it("says in plain words what is missing, never that a read failed, with the empty status", async () => {
    await using screen = await render(
      <>
        {PANELS.map(({ id, Component }) => (
          <Component key={id} status={emptyStatus} now={NOW} />
        ))}
      </>,
    );
    const text = screen.container.textContent ?? "";
    expect(text).not.toMatch(/could not be read|probe failed|stale|1970/i);
    for (const words of [
      "No jobs yet. Jobs appear here when the Foreman delegates work.",
      "No crew readings yet.",
      "No reviews yet.",
      "No pull requests yet.",
      "No bake-offs yet.",
      "No specs yet.",
      "No projects yet.",
      "No Macs yet.",
      "No routing yet.",
    ]) {
      expect(text).toContain(words);
    }
  });

  it.each(CASES)("shows all twelve headings with %s", async (_name, status) => {
    await using screen = await render(
      <>
        {PANELS.map(({ id, Component }) => (
          <Component key={id} status={status} now={NOW} />
        ))}
      </>,
    );
    for (const heading of Object.values(HEADINGS)) {
      await expect
        .element(screen.getByRole("heading", { level: 2, name: heading, exact: true }))
        .toBeVisible();
    }
  });
});
