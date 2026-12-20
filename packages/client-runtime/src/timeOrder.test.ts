import { expect, it } from "vite-plus/test";

import { orderByTime } from "./timeOrder.ts";

it("keeps equal instants in listed order, and reverses them newest first", () => {
  const rows = [
    { id: "comment", date: "2026-07-05T00:30:00Z" },
    { id: "commit", date: "2026-07-04T20:30:00-04:00" },
    { id: "older", date: "2026-07-04T00:00:00Z" },
  ];
  const ids = (newestFirst: boolean) =>
    orderByTime(rows, (row) => row.date, newestFirst).map((row) => row.id);

  expect(ids(false)).toEqual(["older", "comment", "commit"]);
  expect(ids(true)).toEqual(["commit", "comment", "older"]);
});
