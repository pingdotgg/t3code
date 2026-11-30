// @effect-diagnostics nodeBuiltinImport:off - checks the map against client sources on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";

import { KIN_PLACES } from "./places.ts";

const root = NodePath.resolve(import.meta.dirname, "../../../../..");
const read = (file: string) => NodeFS.readFileSync(NodePath.join(root, file), "utf8");

const hasLabel = (source: string, label: string) =>
  ['"', "'", "`"].some((quote) => source.includes(`${quote}${label}${quote}`)) ||
  new RegExp(`>\\s*${RegExp.escape(label)}\\s*<`, "u").test(source);

it("every spoken web control label is present in client copy", () => {
  const source = ["apps/web/src/kin", "packages/client-runtime/src/kin"]
    .flatMap((dir) =>
      NodeFS.readdirSync(NodePath.join(root, dir), { recursive: true, encoding: "utf8" })
        .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
        .map((file) => read(NodePath.join(dir, file))),
    )
    .join("\n");
  const outsideCopy: Readonly<Record<string, string>> = {
    // The Kin composer reuses the shared attachment control.
    "Attach files": "apps/web/src/components/chat/ComposerAttachmentStrip.tsx", // 777, 785
  };
  const labels = new Set([
    "Turn off",
    ...KIN_PLACES.flatMap(({ web }) =>
      web.flatMap((step) => {
        const label = /^(?:section|dialog|sheet|menu|button):(.+)$/.exec(step)?.[1];
        return label === undefined ? [] : [label];
      }),
    ),
  ]);
  const missing = [...labels].filter((label) => {
    // The label survives as legacy copy but the web Connections page never renders it.
    if (label === "Add connection") return true;
    const outside = outsideCopy[label];
    // Money uses a short breadcrumb for the menu item with a file-type qualifier.
    return !hasLabel(
      outside === undefined ? source : read(outside),
      label === "Bills" ? "Bills (photos or PDFs)" : label,
    );
  });
  expect(missing, "Use labels people can find in the web client").toEqual([]);
});
