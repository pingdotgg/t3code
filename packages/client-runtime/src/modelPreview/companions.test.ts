import { describe, expect, it } from "vite-plus/test";

import { resolveModelCompanionPath } from "./companions.ts";

describe("resolveModelCompanionPath", () => {
  it.each([
    ["models/part.gltf", "part.bin", "uri", "models/part.bin"],
    ["models/part.gltf", "./textures/wood%20grain.png", "uri", "models/textures/wood grain.png"],
    ["models/deep/part.obj", "../shared/part.mtl", "literal", "models/shared/part.mtl"],
    ["models/part.obj", "..\\textures\\a.png", "literal", "textures/a.png"],
    ["part.obj", "part.mtl", "literal", "part.mtl"],
    // OBJ and MTL names are spelled as on disk, percent signs included.
    ["models/part.mtl", "finish%20matte.png", "literal", "models/finish%20matte.png"],
  ] as const)(
    "resolves %s → %s (%s) inside the workspace",
    (from, reference, encoding, expected) => {
      expect(resolveModelCompanionPath(from, reference, encoding)).toBe(expected);
    },
  );

  it.each([
    ["part.gltf", "../outside.bin"],
    ["models/part.gltf", "../../outside.bin"],
    ["models/part.obj", "/etc/passwd"],
    ["models/part.obj", "C:\\Windows\\win.ini"],
    ["models/part.gltf", "https://example.com/part.bin"],
    ["models/part.gltf", "file:///etc/passwd"],
    ["models/part.gltf", "//host/share/part.bin"],
    ["models/part.gltf", ""],
    ["../models/part.gltf", "part.bin"],
  ])("blocks %s → %s", (from, reference) => {
    expect(resolveModelCompanionPath(from, reference, "uri")).toBeNull();
    expect(resolveModelCompanionPath(from, reference, "literal")).toBeNull();
  });

  it("decodes escapes only in glTF URIs, so an encoded `..` cannot leave the root", () => {
    expect(
      resolveModelCompanionPath("models/part.gltf", "..%2F..%2Foutside.bin", "uri"),
    ).toBeNull();
    expect(resolveModelCompanionPath("models/part.gltf", "%E0%A4%A", "uri")).toBeNull();
    expect(resolveModelCompanionPath("models/part.obj", "..%2F..%2Fpart.mtl", "literal")).toBe(
      "models/..%2F..%2Fpart.mtl",
    );
  });
});
