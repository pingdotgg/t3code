import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { scopeThreadRef } from "../environment/scoped.ts";
import {
  addSplit,
  removeSplit,
  splitCapacity,
  splitLayout,
  type ThreadSplit,
} from "./threadSplit.ts";

it("keeps one editor per scoped thread through promotion, shrinking and restoring panes", () => {
  const local = EnvironmentId.make("local");
  const main = scopeThreadRef(local, ThreadId.make("a"));
  const remote = scopeThreadRef(EnvironmentId.make("remote"), main.threadId);
  const third = scopeThreadRef(local, ThreadId.make("b"));
  const other = scopeThreadRef(local, ThreadId.make("c"));
  const split: ThreadSplit = {
    capacity: splitCapacity(1400, 800),
    preferStacked: false,
    threads: [],
  };
  expect(addSplit(split, main, { ...main })).toEqual([]);
  const pair = { ...split, threads: addSplit(split, main, remote) };
  expect(addSplit(pair, main, { ...remote })).toBe(pair.threads);
  const stacked = { ...pair, preferStacked: true };
  expect(splitLayout(stacked, remote)).toMatchObject({ stacked: true, visible: [main] });
  expect(addSplit(stacked, remote, third)).toBe(pair.threads);
  expect(splitLayout({ ...stacked, capacity: splitCapacity(900, 500) }, main)).toMatchObject({
    stacked: false,
    visible: [remote],
  });
  const full = { ...pair, threads: addSplit(pair, main, third) };
  expect(addSplit(full, main, other)).toBe(full.threads);
  expect(splitLayout(full, main).visible).toEqual([remote, third]);
  expect(splitLayout(full, other).peers).toEqual([]);

  const narrow = { ...full, capacity: splitCapacity(700, 500) };
  expect(splitLayout(narrow, remote)).toMatchObject({
    canAdd: false,
    peers: [main, third],
    visible: [],
  });
  const tall = { ...narrow, capacity: splitCapacity(700, 800) };
  expect(splitLayout(tall, remote)).toMatchObject({ stacked: true, visible: [main] });
  expect(splitLayout(full, remote).visible).toEqual([main, third]);
  const wider = { ...narrow, capacity: splitCapacity(1000, 500) };
  expect(splitLayout(wider, remote).visible).toEqual([main]);
  const remaining = removeSplit(wider.threads, main);
  expect(splitLayout({ ...wider, threads: remaining }, remote).visible).toEqual([third]);
  expect(removeSplit(remaining, third)).toEqual([]);
});
