import { assert, it } from "@effect/vitest";

import { JSX_SEEDS, messagesFromJsx } from "./jsxSeeds.ts";

const whoosh = JSX_SEEDS.find((seed) => seed.web === "b8366d1d16d38d54");

// apps/web's catalog entries for <T>Whoosh <span>(Default)</span></T>, copied as they are.
const entry = (marker: string) => ["Whoosh ", { t: "span", i: 1, c: marker }];

it("an apps/web <T> entry fills the outer message and each element's message", () => {
  assert.isDefined(whoosh);
  if (whoosh === undefined) return;
  assert.deepStrictEqual(messagesFromJsx(whoosh, entry("(Default)")), {
    f50c478d3715f373: "(Default)",
    f532ba89aa2610e9: ["Whoosh ", ["default"]],
  });
  // Korean and Chinese keep apps/web's visible label, not its separately translated aria text.
  assert.deepStrictEqual(messagesFromJsx(whoosh, entry("(기본값)")), {
    f50c478d3715f373: "(기본값)",
    f532ba89aa2610e9: ["Whoosh ", ["default"]],
  });
  assert.deepStrictEqual(messagesFromJsx(whoosh, entry("（默认）")), {
    f50c478d3715f373: "（默认）",
    f532ba89aa2610e9: ["Whoosh ", ["default"]],
  });
});

it("a word order that moves the element keeps the text around it", () => {
  if (whoosh === undefined) return;
  assert.deepStrictEqual(messagesFromJsx(whoosh, [{ t: "span", i: 1, c: "(Std)" }, " Whoosh"]), {
    f50c478d3715f373: "(Std)",
    f532ba89aa2610e9: [["default"], " Whoosh"],
  });
});

it("an entry the table doesn't describe is left alone", () => {
  if (whoosh === undefined) return;
  assert.isNull(messagesFromJsx(whoosh, "Whoosh (Default)"));
  assert.isNull(messagesFromJsx(whoosh, ["Whoosh ", { t: "b", i: 2, c: "(Default)" }]));
  assert.isNull(
    messagesFromJsx(whoosh, ["Whoosh ", { t: "span", i: 1, c: [{ t: "b", i: 2, c: "x" }] }]),
  );
});
