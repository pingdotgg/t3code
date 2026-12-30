import { expect, it } from "vite-plus/test";

import { SpokenTurn } from "./SpokenTurn.ts";

const setup = () => {
  const overs: Array<string> = [];
  const turn = new SpokenTurn((id, cut) => void overs.push(`${id ?? "none"} ${cut ?? "played"}`));
  return { overs, turn };
};

it("a reply is over once the server has sent it all and every piece has played", () => {
  const { overs, turn } = setup();
  turn.begin(1);
  turn.queued()();
  const last = turn.queued();
  turn.end(1);
  expect(overs).toEqual([]);
  last();
  expect(overs).toEqual(["1 played"]);
});

it("a reply that is cut off is over at once, and its pieces don't end the next one", () => {
  const { overs, turn } = setup();
  turn.begin(1);
  const old = turn.queued();
  turn.cut("user");
  turn.begin(2);
  const next = turn.queued();
  turn.end(2);
  old();
  expect(overs).toEqual(["1 user"]);
  next();
  expect(overs).toEqual(["1 user", "2 played"]);
});

it("the server always gets an answer: for a reply that never began, or whose speaker is gone", () => {
  const { overs, turn } = setup();
  turn.end(1);
  turn.begin(2);
  turn.queued();
  turn.lost();
  turn.end(2);
  expect(overs).toEqual(["1 played", "2 played"]);
});

it("a piece that ends after its speaker was lost doesn't keep the reply from being over", () => {
  const { overs, turn } = setup();
  turn.begin(1);
  const late = turn.queued();
  turn.lost();
  late();
  turn.end(1);
  expect(overs).toEqual(["1 played"]);
});

it("the user talking between two replies is told of, and a next reply or Stop there isn't", () => {
  const { overs, turn } = setup();
  turn.cut("user");
  turn.cut("stop");
  turn.cut("next");
  turn.begin(1);
  turn.begin(2);
  expect(overs).toEqual(["none user", "1 user"]);
});
