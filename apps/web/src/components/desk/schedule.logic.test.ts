import { describe, expect, it } from "vite-plus/test";

import { scheduleWake } from "./schedule.logic";

const at = (iso: string) => new Date(iso);

describe("scheduleWake", () => {
  it("does not wake at Thursday 23:00 Europe/Dublin after a 21:00 cover", () => {
    expect(
      scheduleWake("slack", at("2026-12-17T23:00:00.000Z"), at("2026-12-17T21:00:00.000Z")),
    ).toBeNull();
  });

  it("covers Thursday 21:00 through Friday 06:00 in one span", () => {
    expect(
      scheduleWake("slack", at("2026-12-18T06:00:00.000Z"), at("2026-12-17T21:00:00.000Z")),
    ).toEqual({
      from: "2026-12-17T21:00:00.000Z",
      to: "2026-12-18T06:00:00.000Z",
    });
  });

  it("folds a sleep from 10:00 to 15:10 into one span, and a second poll does not wake", () => {
    const first = scheduleWake(
      "slack",
      at("2026-12-17T15:10:00.000Z"),
      at("2026-12-17T10:00:00.000Z"),
    );
    expect(first).toEqual({
      from: "2026-12-17T10:00:00.000Z",
      to: "2026-12-17T15:10:00.000Z",
    });
    expect(
      scheduleWake("slack", at("2026-12-17T15:10:00.000Z"), at("2026-12-17T15:10:00.000Z")),
    ).toBeNull();
  });

  it("wakes meetings at 10:00 and team updates at 09:45, not on the hours between", () => {
    expect(
      scheduleWake("meetings", at("2026-12-17T11:00:00.000Z"), at("2026-12-17T06:00:00.000Z")),
    ).toEqual({
      from: "2026-12-17T06:00:00.000Z",
      to: "2026-12-17T11:00:00.000Z",
    });
    expect(
      scheduleWake("team-updates", at("2026-12-17T09:45:00.000Z"), at("2026-12-16T09:45:00.000Z")),
    ).toEqual({
      from: "2026-12-16T09:45:00.000Z",
      to: "2026-12-17T09:45:00.000Z",
    });
    expect(
      scheduleWake("meetings", at("2026-12-17T09:00:00.000Z"), at("2026-12-17T06:00:00.000Z")),
    ).toBeNull();
  });
});
