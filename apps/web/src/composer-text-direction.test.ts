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
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import { composerTextDirections } from "@t3tools/client-runtime/composer-editor/text-direction";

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
  it("keeps a code block left to right inside Arabic text", () => {
    expect(directions("اكتب الدالة\n```\n// احسب مجموع القيم هنا\n```\nثم اختبرها")).toEqual([
      "rtl",
      "ltr",
      "rtl",
    ]);
  });

  it("keeps a leading Arabic-Indic year right to left until letters decide", () => {
    expect(directions("۱۴۰۵ ")).toEqual(["rtl"]);
    expect(directions("١٤٠٥ کال")).toEqual(["rtl"]);
    expect(directions("۱۴۰۵ was the year")).toEqual(["ltr"]);
    expect(directions("2024 ")).toEqual([null]);
  });
});
