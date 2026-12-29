import { createParser } from "@openuidev/lang-core";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { HUB_OPENUI_FENCE } from "./blocks.ts";
import { HUB_OPENUI_COMPONENT_NAMES, hubOpenUiPromptLibrary } from "./library.ts";
import { hubOpenUiProgramProblems } from "./check.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the test reads a source file synchronously.
import * as NodeFS from "node:fs";

import { hubOpenUiInstructionSections } from "./prompt.ts";
import { generateHubOpenUiInstructionSections } from "./promptGenerate.ts";

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const parser = createParser(hubOpenUiPromptLibrary.toJSONSchema());

describe("Hub OpenUI instructions", () => {
  it("match what the library generates, so the checked-in text has not drifted", () => {
    expect(hubOpenUiInstructionSections(), "Run `vp run generate` in packages/openui.").toEqual(
      generateHubOpenUiInstructionSections(),
    );
  });

  it("are plain text the server reads without loading zod or lang-core", () => {
    const source = NodeFS.readFileSync(new URL("./prompt.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/^\s*import\s/m);
  });

  const sections = hubOpenUiInstructionSections();
  const all = sections.join("\n\n");

  it("stay inside the byte budget every turn pays for", () => {
    for (const section of sections) {
      // Codex truncates an additionalContext entry over 4,000 bytes.
      expect(bytes(section)).toBeLessThan(4_000);
    }
    const total = bytes(all);
    // About four bytes a token, which is how Codex counts its entries.
    expect(
      total,
      `${sections.map(bytes).join(" + ")} = ${total} bytes, about ${Math.ceil(total / 4)} tokens`,
    ).toBeLessThanOrEqual(3_200);
  });

  it("name every component of the library, and nothing the client cannot draw", () => {
    const signatures = sections.find((section) => section.includes("Components:"))!;
    for (const name of HUB_OPENUI_COMPONENT_NAMES) {
      expect(signatures).toContain(`\n${name}(`);
    }
    const taught = [...signatures.matchAll(/^([A-Z][A-Za-z]+)\(/gm)].map((match) => match[1]);
    expect(taught.toSorted()).toEqual([...HUB_OPENUI_COMPONENT_NAMES].toSorted());
  });

  it("give an example that parses without a single error", () => {
    const example = new RegExp(`\`\`\`${HUB_OPENUI_FENCE}\\n([\\s\\S]*?)\\n\`\`\``).exec(all)?.[1];
    expect(example).toBeDefined();
    expect(hubOpenUiProgramProblems(example!)).toEqual([]);
    expect(parser.parse(example!).root?.typeName).toBe("Card");
    expect(hubOpenUiProgramProblems('root = Card([Text("cut off')).not.toEqual([]);
  });

  it("teach actions that parse", () => {
    for (const line of all.matchAll(/`(Button\("[^`]+\)\))`/g)) {
      const { meta } = parser.parse(`root = Card([b])\nb = ${line[1]}`);
      expect(meta.errors).toEqual([]);
    }
    expect(all).toContain("@ToAssistant");
    expect(all).toContain("@OpenUrl");
  });
});

describe("Hub OpenUI parser on hostile model output", () => {
  const hostile = {
    "an unknown component": 'root = Card([x])\nx = Iframe("https://evil.test")',
    "a data query": 'root = Card([t])\nt = Table(["a"], Query("db", {}))',
    "html in a string": 'root = Card([Text("<img src=x onerror=alert(1)>")])',
    "an unclosed string": 'root = Card([Text("never closed',
    garbage: "}{)(][ ;;; \u0000 ```",
    "empty input": "",
    "a very long program": Array.from(
      { length: 5_000 },
      (_, index) => `s${index} = Text("line ${index}")`,
    )
      .concat(['root = Card([s0], "t")'])
      .join("\n"),
    "deep nesting": `root = Card([Text(${"[".repeat(300)}${"]".repeat(300)})])`,
  };

  it.each(Object.entries(hostile))("does not throw on %s", (_name, program) => {
    expect(() => parser.parse(program)).not.toThrow();
  });

  it("reports an unknown component instead of drawing it", () => {
    const { meta } = parser.parse(hostile["an unknown component"]);
    expect(meta.errors.map((error) => error.code)).toContain("unknown-component");
  });
});

describe("Hub OpenUI network use", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // lang-core has opt-in runtime telemetry to PostHog, read from OPENUI_RUNTIME_TELEMETRY_ENABLED,
  // and an install script that sends its own (blocked here by pnpm allowBuilds). Its post goes out
  // from a later tick, so a quiet fetch spy alone proves nothing: the opted-in parse that follows
  // must be the only call, which also shows that the spy and the path it watches work.
  it("calls fetch only for a parse that opted into telemetry", async () => {
    vi.stubEnv("OPENUI_RUNTIME_TELEMETRY_ENABLED", "");
    vi.stubEnv("OPENUI_TELEMETRY_DISABLED", "");
    vi.stubEnv("DO_NOT_TRACK", "");
    const fetchSpy = vi.fn(() => Promise.resolve(new Response("{}")));
    vi.stubGlobal("fetch", fetchSpy);
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.resetModules();

    const { createParser: freshParser } = await import("@openuidev/lang-core");
    const { hubOpenUiPromptLibrary: library } = await import("./library.ts");
    const { hubOpenUiInstructionSections: write } = await import("./prompt.ts");
    const program = 'root = Card([Text("hi")], "t")';
    const freshHubParser = freshParser(library.toJSONSchema());

    expect(write().length).toBeGreaterThan(0);
    expect(freshHubParser.parse(program).meta.errors).toEqual([]);

    vi.stubEnv("OPENUI_RUNTIME_TELEMETRY_ENABLED", "1");
    freshHubParser.parse(program);
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalled(), { timeout: 5_000 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
