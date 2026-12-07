import { getSchemaByResolvedExtensions, resolveExtensions } from "@tiptap/core";
import { Node as ProseMirrorNode } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vite-plus/test";

import {
  buildDocJson,
  ComposerBlockExtensions,
  ComposerCodeBlockExtension,
  ComposerCodeExtension,
  ComposerListExtensions,
  type ComposerChipResolver,
} from "./composer-rich-text-doc";
import { composerTextDirections } from "./composer-text-direction";

const knownChips: ComposerChipResolver = {
  skill: (name) => ({ label: name, description: null }),
  model: () => false,
};

const schema = getSchemaByResolvedExtensions(
  resolveExtensions([
    StarterKit.configure({
      blockquote: false,
      bulletList: false,
      codeBlock: false,
      heading: false,
      horizontalRule: false,
      listItem: false,
      orderedList: false,
      code: false,
    }),
    ComposerCodeExtension,
    ComposerCodeBlockExtension,
    ...ComposerListExtensions,
    ...ComposerBlockExtensions,
  ]),
);

function directions(value: string) {
  const doc = ProseMirrorNode.fromJSON(schema, buildDocJson(value, knownChips));
  return composerTextDirections(doc).blocks;
}

describe("composerTextDirections", () => {
  it("keeps a code block left to right inside Arabic text", () => {
    expect(directions("اكتب الدالة\n```\n// احسب مجموع القيم هنا\n```\nثم اختبرها")).toEqual([
      "rtl",
      "ltr",
      "rtl",
    ]);
  });
});
