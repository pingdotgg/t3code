import { expect, it } from "vite-plus/test";

import { gradeSummary, type SummaryCase } from "./grade.ts";

const fixture: SummaryCase = {
  id: "test",
  reader: "Dana",
  isThread: false,
  messages: [["Alex", "Launch is Monday."]],
  must: [/monday/i],
  mustNot: [/^banana/i],
  cites: [1],
};

it("passes a cited summary, and names what is wrong with another", () => {
  expect(gradeSummary(fixture, { points: [{ text: "Launch is Monday.", messages: [0] }] })).toEqual(
    [],
  );
  expect(gradeSummary(fixture, { points: [{ text: "Banana **bold**", messages: [] }] })).toEqual([
    "cites nothing: Banana **bold**",
    "not plain text: Banana **bold**",
    "missing /monday/i",
    "has /^banana/i",
    "does not cite message 1",
  ]);
  expect(gradeSummary({ ...fixture, must: [], cites: [] }, { points: [] })).toEqual(["no points"]);
});
