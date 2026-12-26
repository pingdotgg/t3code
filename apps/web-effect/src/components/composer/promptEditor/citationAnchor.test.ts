import { assert, it } from "@effect/vitest";
import { Schema } from "@tiptap/pm/model";

import { citationBeforeCaret } from "./citationAnchor.ts";

const schema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { content: "inline*", group: "block" },
    text: { group: "inline" },
    "composer-citation": { inline: true, group: "inline", atom: true },
  },
});

// A saved citation comment leaves the prompt as the chip and the space after it.
const doc = schema.node("doc", null, [
  schema.node("paragraph", null, [schema.node("composer-citation"), schema.text(" ")]),
]);

it("Shift+Tab from past a saved citation's trailing space finds its chip (#48035)", () => {
  assert.strictEqual(citationBeforeCaret(doc.resolve(2)), 1);
  assert.strictEqual(citationBeforeCaret(doc.resolve(3)), 1);
  assert.isNull(citationBeforeCaret(doc.resolve(1)));
});
