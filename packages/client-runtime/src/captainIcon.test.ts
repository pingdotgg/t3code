import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import {
  CAPTAIN_MARKS,
  captainIconMenu,
  captainIconOf,
  captainIconOfMenu,
  captainMarkSvg,
  withCaptainIconSlot,
} from "./captainIcon.ts";

const id = ThreadId.make("thread:captain");
const promotedAt = "2027-01-01T00:00:00.000Z";

it("gives a captain without an icon a mark that stays the same, and other threads none", () => {
  const icon = captainIconOf({ id, captain: { promotedAt } });
  expect(CAPTAIN_MARKS.map(({ name }) => ({ kind: "t3", name }))).toContainEqual(icon);
  expect(captainIconOf({ id, captain: { promotedAt, status: "Shipping" } })).toEqual(icon);
  expect(captainIconOf({ id, captain: null })).toBeNull();
});

it("draws a mark from a newer client as a known one", () => {
  expect(captainMarkSvg("not-drawn-yet")).toBe(captainMarkSvg("chevrons"));
  expect(captainMarkSvg("toString")).toBe(captainMarkSvg("chevrons"));
});

it("offers every mark and the default, and ticks the current one", () => {
  const ticked = (current: Parameters<typeof captainIconMenu>[0]) =>
    captainIconMenu(current, mSource)
      .choices.filter(({ on }) => on)
      .map((choice) => captainIconOfMenu(choice.id));
  expect(ticked(undefined)).toEqual([null]);
  expect(ticked({ kind: "t3", name: "ring" })).toEqual([{ kind: "t3", name: "ring" }]);
  expect(ticked({ kind: "emoji", emoji: "🚀" })).toEqual([]);
  expect(captainIconOfMenu("captain:ring")).toBeUndefined();
});

it("finds the icon a place before the title when the row layout has none", () => {
  const token = <Id extends "title" | "time" | "projectIcon">(id: Id) => ({
    id,
    form: null,
    key: id,
  });
  const row = {
    top: [token("time")],
    middle: [token("title")],
    bottom: [],
    hidden: [],
    keepLines: [],
  };
  expect(withCaptainIconSlot(row)).toEqual({
    ...row,
    middle: [token("projectIcon"), token("title")],
  });
  const placed = { ...row, bottom: [token("projectIcon")] };
  expect(withCaptainIconSlot(placed)).toBe(placed);
});
