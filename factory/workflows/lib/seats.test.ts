import { describe, expect, it } from "vite-plus/test";

import { deriveSeats, seatIdFromTitle, type SeatAgentRow, type SeatWorkerRow } from "./seats.ts";

const agent = (extra: Partial<SeatAgentRow> & { title: string }): SeatAgentRow => ({
  key: `agent-${extra.title}`,
  crew: "claude",
  model: "claude-opus-5-5",
  state: "working",
  ...extra,
});

const worker = (extra: Partial<SeatWorkerRow>): SeatWorkerRow => ({
  key: "worker-1",
  crew: "grok",
  model: "grok-build-1",
  stage: "building",
  ...extra,
});

const seatOf = (seats: ReturnType<typeof deriveSeats>, id: string) =>
  seats.find((seat) => seat.id === id);

describe("seatIdFromTitle", () => {
  it.each([
    ["Senior 3: build the ledger", "senior-3"],
    ["Junior 2: fix the import", "junior-2"],
    ["Reviewer B: review the panel", "reviewer-b"],
    ["Reviewer A", "reviewer-a"],
    ["Integrator", "integrator"],
    ["Foreman", "foreman"],
    ["cto", "cto"],
    ["product-owner", "product-manager"],
    ["security-risk", "security-risk"],
    ["design-lead", "design-lead"],
    ["qa-lead", "qa"],
    ["A chat about something else", null],
  ])("reads %j as %j", (title, id) => {
    expect(seatIdFromTitle(title)).toBe(id);
  });

  it("reads the role before the colon, not the task after it", () => {
    expect(seatIdFromTitle("Senior 3: review the security model")).toBe("senior-3");
    expect(seatIdFromTitle("Junior 1: ask the CTO")).toBe("junior-1");
  });
});

describe("deriveSeats", () => {
  it("lists every fixed seat as idle when nobody holds one", () => {
    const seats = deriveSeats([], []);
    expect(seats.map((seat) => seat.name)).toEqual([
      "CTO",
      "Product Manager",
      "Foreman",
      "Security and Risk",
      "Design lead",
      "QA",
      "Reviewer A",
      "Reviewer B",
      "Integrator",
      "Senior 1",
      "Senior 2",
      "Junior 1",
      "Junior 2",
      "Junior 3",
      "Junior 4",
      "Junior 5",
    ]);
    for (const seat of seats) {
      expect(seat.agentKey).toBeNull();
      expect(seat.workerKey).toBeNull();
    }
  });

  it("lets a worker with an explicit seat hold it", () => {
    const seats = deriveSeats([], [worker({ seat: "senior-1" })]);
    expect(seatOf(seats, "senior-1")).toMatchObject({
      crew: "grok",
      model: "grok-build-1",
      agentKey: null,
      workerKey: "worker-1",
    });
  });

  it("lets a teammate named for a seat hold it, adding seniors past two", () => {
    const seats = deriveSeats([agent({ title: "Senior 3: build the ledger" })], []);
    expect(seatOf(seats, "senior-3")).toMatchObject({
      crew: "claude",
      model: "claude-opus-5-5",
      agentKey: "agent-Senior 3: build the ledger",
      workerKey: null,
    });
    expect(seatOf(seats, "senior-1")?.agentKey).toBeNull();
  });

  it.each([
    ["cto", "cto"],
    ["product-owner", "product-manager"],
    ["security-risk", "security-risk"],
    ["design-lead", "design-lead"],
    ["qa-lead", "qa"],
    ["integrator", "integrator"],
  ])("seats the %s subagent file", (title, id) => {
    const seats = deriveSeats([agent({ title })], []);
    expect(seatOf(seats, id)?.agentKey).toBe(`agent-${title}`);
  });

  it("frees a seat whose holder has finished", () => {
    const seats = deriveSeats(
      [agent({ title: "Reviewer A", state: "done" })],
      [worker({ seat: "senior-1", stage: "done" })],
    );
    expect(seatOf(seats, "reviewer-a")?.agentKey).toBeNull();
    expect(seatOf(seats, "senior-1")?.workerKey).toBeNull();
  });

  it("keeps a seat's home crew and model while idle, and leaves the rest uncollected", () => {
    const seats = deriveSeats([], []);
    expect(seatOf(seats, "cto")).toMatchObject({ crew: "claude", model: "Opus" });
    expect(seatOf(seats, "foreman")).toMatchObject({ crew: "claude", model: "Sonnet" });
    expect(seatOf(seats, "design-lead")).toMatchObject({ crew: null, model: null });
    expect(seatOf(seats, "senior-1")).toMatchObject({ crew: null, model: null });
  });

  it("falls back to the home crew and model when the holder has none", () => {
    const seats = deriveSeats([{ key: "a-cto", title: "cto", crew: null, state: "working" }], []);
    expect(seatOf(seats, "cto")).toMatchObject({ crew: "claude", model: "Opus" });
  });

  it("bounds the seniors it will show", () => {
    const seats = deriveSeats(
      [agent({ title: "Senior 20: x" }), agent({ title: "Senior 21: y" })],
      [],
    );
    expect(seatOf(seats, "senior-20")).toBeDefined();
    expect(seatOf(seats, "senior-21")).toBeUndefined();
  });
});
