import { expect, it } from "vite-plus/test";

import { savedViewSelection } from "./savedViews.ts";

const reviews = { id: "v1", query: "bug" };
const allOpen = { id: "v2", query: "" };
const matching = (query: string) => (view: { query: string }) => view.query === query;

it("keeps the matched view selected after the filters change", () => {
  const initial = savedViewSelection([reviews, allOpen], null, matching("bug"));
  expect(initial).toEqual({ view: reviews, modified: false });
  expect(savedViewSelection([reviews, allOpen], "v1", matching("bug fix"))).toEqual({
    view: reviews,
    modified: true,
  });
});

it("falls back to a matching view when the selected one is deleted", () => {
  expect(savedViewSelection([allOpen], "v1", matching(""))).toEqual({
    view: allOpen,
    modified: false,
  });
  expect(savedViewSelection([allOpen], "v1", matching("bug"))).toEqual({
    view: undefined,
    modified: false,
  });
});
