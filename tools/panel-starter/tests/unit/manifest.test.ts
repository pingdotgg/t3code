import { describe, expect, test } from "bun:test";

import { panel } from "@/panel";
import { type AnyTool, validateManifest } from "@conn/panel-sdk";

const onDisk = await Bun.file(new URL("../../conn-panel.json", import.meta.url)).json();

describe("conn-panel.json", () => {
  test("is exactly what src/panel.ts generates", () => {
    expect(onDisk).toEqual(JSON.parse(JSON.stringify(panel.manifest)));
  });

  test("passes the checks Conn applies when loading it", () => {
    expect(validateManifest(onDisk)).toEqual([]);
  });

  test("declares exactly the tools the handler registry implements", () => {
    const declared = (onDisk.tools as { name: string }[]).map((tool) => tool.name);
    const tools: Record<string, AnyTool> = panel.definition.tools;
    expect(declared).toEqual(Object.keys(tools));
    for (const tool of onDisk.tools as { name: string; inputSchema: unknown }[]) {
      expect(tool.inputSchema).toEqual(tools[tool.name]!.input.json);
    }
  });

  test("every enum value the schema advertises is accepted by the handler", async () => {
    const tone = onDisk.tools[0].inputSchema.properties.tone;
    for (const value of tone.enum as string[]) {
      const result = await panel.run(
        "add_note",
        { text: "x", tone: value },
        {
          context: { ownerKey: `enum-${value}` },
          bridge: null,
          source: "agent",
        },
      );
      expect(result).toMatchObject({ note: { tone: value } });
    }
  });

  // Each row mirrors a rule in `load_addon_dir` (apps/conn-gpui/.../panels/addons.rs).
  const base = { id: "x", name: "x", entry: "dist/index.html" };
  test.each([
    [{ ...base, id: "Bad_Id" }, "id must match"],
    [{ ...base, id: "a".repeat(49) }, "id must match"],
    [{ ...base, name: " " }, "name must be a non-empty"],
    [{ id: "x", name: "x" }, "declare at least one of entry"],
    [{ ...base, entry: "../outside.html" }, "entry must stay inside the add-on folder"],
    [{ ...base, entry: "/abs/index.html" }, "entry must be relative"],
    [{ ...base, entry: "dist\\index.html" }, "entry contains illegal characters"],
    [{ ...base, entry: "./" }, "entry must reference a file"],
    [{ ...base, devUrl: "http://example.com" }, "devUrl must be an http:// loopback"],
    [{ ...base, devUrl: "http://127.0.0.2:5190" }, "devUrl must be an http:// loopback"],
    [{ ...base, devUrl: "https://localhost:5190" }, "devUrl must be an http:// loopback"],
    [{ ...base, devUrl: "http://u:p@localhost:5190" }, "devUrl must be an http:// loopback"],
    [{ ...base, url: "http://example.com" }, "url must be an https://"],
    [{ ...base, previewUrl: "ftp://example.com" }, "previewUrl must be an https://"],
    [{ ...base, orbitProject: "Orbit Panel" }, "orbitProject must be a lowercase slug"],
    [{ ...base, needsProject: "yes" }, "needsProject must be a boolean"],
    [{ ...base, capabilities: "api.send" }, "capabilities must be an array of strings"],
    [{ ...base, tools: {} }, "tools must be an array"],
    [{ ...base, icon: 1 }, "icon must be a string or null"],
    [{ ...base, needsProject: null }, "needsProject must be a boolean"],
    [
      { id: "x", name: "x", icon: null, entry: null, url: null, previewUrl: null, devUrl: null },
      "declare at least one of entry",
    ],
    [{ ...base, tools: [{ description: "d" }] }, "tools[0].name must be a string"],
    [{ ...base, tools: [{ name: "t", description: 1 }] }, "tools[0].description must be a string"],
  ])("rejects what Conn rejects: %j", (manifest, message) => {
    expect(validateManifest(manifest).join("; ")).toContain(message);
  });

  test.each([
    [base],
    [{ id: "x", name: " Spaced ", devUrl: "http://localhost:5190" }],
    [{ id: "x", name: "x", devUrl: "http://[::1]:5190" }],
    [{ id: "x", name: "x", devUrl: "https://panel.orbit" }],
    [{ id: "x", name: "x", devUrl: "http://panel.test" }],
    [{ id: "x", name: "x", url: "https://example.com/panel" }],
    [{ id: "x", name: "x", previewUrl: "http://127.0.0.1:4000" }],
    [{ ...base, entry: "./dist//index.html", orbitProject: "orbit-panel", unknownField: 1 }],
    [{ ...base, tools: [{ name: "any name Conn accepts" }] }],
    // serde reads `null` as `None` for the six `Option<String>` fields.
    [{ ...base, icon: null, url: null, previewUrl: null, orbitProject: null, devUrl: null }],
    [{ id: "x", name: "x", entry: null, devUrl: "http://127.0.0.1:5190" }],
  ])("accepts what Conn accepts: %j", (manifest) => {
    expect(validateManifest(manifest)).toEqual([]);
  });
});
