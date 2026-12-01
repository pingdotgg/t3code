import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { pluginPresentationFields } from "./pluginPresentation.ts";

const decode = Schema.decodeUnknownSync(Schema.Struct(pluginPresentationFields));
const command = { id: "draft", name: "Draft", prompt: "Draft text", shortcut: "mod+shift+j" };
const panel = { id: "overview", name: "Overview", html: "<p>Overview</p>" };

describe("plugin presentation fields", () => {
  it("accepts bounded declarative contributions", () => {
    const input = { commands: [command], panels: [panel], appearance: { fontSize: 16 } };
    expect(decode(input)).toEqual(input);
  });

  it("rejects oversized prompts and panel HTML", () => {
    expect(() => decode({ commands: [{ ...command, prompt: "x".repeat(513) }] })).toThrow();
    expect(() => decode({ panels: [{ ...panel, html: "x".repeat(2049) }] })).toThrow();
  });

  it("rejects duplicate contribution IDs and unsafe style values", () => {
    expect(() => decode({ commands: [command, command] })).toThrow();
    expect(() => decode({ panels: [panel, panel] })).toThrow();
    expect(() => decode({ appearance: { background: 'url("https://example.test")' } })).toThrow();
    expect(() => decode({ appearance: { fontSize: 25 } })).toThrow();
  });
});

describe("host-backed plugin panels", () => {
  it("accepts only declared capabilities and requires a panel body", () => {
    for (const data of ["git-history", "thread-execution", "github-status", "xai-voice"]) {
      const contribution = { id: "host-panel", name: "Host panel", data };
      expect(decode({ panels: [contribution] })).toEqual({ panels: [contribution] });
    }
    expect(() => decode({ panels: [{ id: "blank", name: "Blank panel" }] })).toThrow();
    expect(() =>
      decode({ panels: [{ id: "url", name: "URL", data: "https://example.test" }] }),
    ).toThrow();
  });
});

it("limits CSS to bounded static HTML panels", () => {
  const styledPanel = { ...panel, css: "p { color: CanvasText; }" };
  expect(decode({ panels: [styledPanel] }).panels).toEqual([styledPanel]);
  expect(() => decode({ panels: [{ ...panel, css: "x".repeat(4097) }] })).toThrow();
  expect(() => decode({ panels: [{ ...styledPanel, data: "xai-voice" }] })).toThrow();
});
