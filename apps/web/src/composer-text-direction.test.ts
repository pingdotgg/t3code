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
} from "./composer-rich-text-doc";
import { composerTextDirections } from "./composer-text-direction";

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
  const doc = ProseMirrorNode.fromJSON(
    schema,
    buildDocJson(value, (name) => ({ label: name, description: null })),
  );
  return composerTextDirections(doc).blocks;
}

describe("composerTextDirections", () => {
  it("keeps a leading year on the right while typing Pashto", () => {
    expect(directions("۱۴۰۵ ")).toEqual(["rtl"]);
    expect(directions("۱۴۰۵ کال")).toEqual(["rtl"]);
    expect(directions("١٤٠٥ ")).toEqual(["rtl"]);
    expect(directions("۱۴۰۵ files")).toEqual(["ltr"]);
    expect(directions("1405 ")).toEqual([null]);
  });

  it("keeps a code block left to right inside Arabic text", () => {
    expect(directions("اكتب الدالة\n```\n// احسب مجموع القيم هنا\n```\nثم اختبرها")).toEqual([
      "rtl",
      "ltr",
      "rtl",
    ]);
  });
});
