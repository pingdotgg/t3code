import { expect, it } from "vite-plus/test";

import { graphifyQueryArgs } from "./GraphifyContext.ts";

it("passes the query as one argv entry, never through a shell", () => {
  expect(graphifyQueryArgs('a "b" && c', "/p/graphify-out/graph.json")).toEqual([
    "query",
    'a "b" && c',
    "--graph",
    "/p/graphify-out/graph.json",
  ]);
});
