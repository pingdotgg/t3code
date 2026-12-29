import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { TANDEM_MEMORY_DEFAULT } from "@t3tools/contracts/desktopControl";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerSettingsService } from "../serverSettings.ts";
import {
  layer,
  memoryForPrompt,
  rememberIn,
  TANDEM_MEMORY_MAX_BYTES,
  TandemMemory,
} from "./TandemMemory.ts";

const written = (result: ReturnType<typeof rememberIn>) => {
  if (typeof result === "string") throw new Error(result);
  return result.text;
};

describe("rememberIn", () => {
  it("files a fact under its heading and replaces it by key", () => {
    const first = written(
      rememberIn(TANDEM_MEMORY_DEFAULT, {
        key: "browser",
        about: "this-mac",
        fact: 'The browser is "Brave Browser", opened with open "Brave Browser".',
      }),
    );
    expect(first).toContain('## This Mac\n- browser: The browser is "Brave Browser"');
    const fixed = written(
      rememberIn(first, {
        key: "browser",
        about: "this-mac",
        fact: 'The browser is "Brave Browser Beta"; "Brave Browser" opens stable Brave.',
      }),
    );
    expect(fixed.match(/- browser:/g)).toHaveLength(1);
    expect(fixed).toContain('- browser: The browser is "Brave Browser Beta"');
    expect(written(rememberIn(fixed, { key: "browser" }))).not.toContain("- browser:");
  });

  it("keeps coordinates and sizes", () => {
    const fact = "The Hub's window usually sits at 120 80 1400 900 on display 1.";
    expect(written(rememberIn("", { key: "hub-window", about: "this-mac", fact }))).toContain(fact);
  });

  it("keeps a fact on one line and refuses credentials and contact details", () => {
    const text = written(rememberIn("", { key: "x", fact: "one\n## Not a heading" }));
    expect(text.split("\n").filter((line) => line.startsWith("#"))).toEqual(["## Techniques"]);
    for (const fact of [
      "Log in with password: hunter2hunter2",
      "Ask jo@example.com for access",
      "Call +1 (555) 010-0199 for help",
    ]) {
      expect(rememberIn("", { key: "x", fact })).toBeTypeOf("string");
    }
  });

  it("refuses to grow past the cap but still lets entries shrink", () => {
    const full = `## Techniques\n${"- filler: " + "x".repeat(TANDEM_MEMORY_MAX_BYTES)}`;
    expect(rememberIn(full, { key: "new", fact: "More." })).toContain("full");
    expect(written(rememberIn(full, { key: "filler", fact: "Short." }))).toContain(
      "- filler: Short.",
    );
  });
});

describe("memoryForPrompt", () => {
  it("fits the cap and drops whole lines", () => {
    const long = Array.from({ length: 200 }, (_, i) => `- k${i}: ${"y".repeat(40)}`).join("\n");
    const prompt = memoryForPrompt(long)!;
    expect(new TextEncoder().encode(prompt).length).toBeLessThanOrEqual(TANDEM_MEMORY_MAX_BYTES);
    expect(prompt.endsWith("y")).toBe(true);
    expect(memoryForPrompt("  \n ")).toBeUndefined();
  });
});

describe("TandemMemory", () => {
  const thread = ThreadId.make("thread-1");
  const memoryLayer = (enabled: boolean) =>
    layer.pipe(Layer.provide(ServerSettingsService.layerTest({ tandemMemoryEnabled: enabled })));

  it.effect("sends a thread the note once, again only when it changes or may be lost", () =>
    Effect.gen(function* () {
      const memory = yield* TandemMemory;
      expect(yield* memory.forThread(thread, "session:0")).toContain("## Techniques");
      // Later turns of the same context don't repeat it.
      expect(yield* memory.forThread(thread, "session:0")).toBeUndefined();
      expect(yield* memory.forThread(thread, "session:0")).toBeUndefined();
      yield* memory.remember({
        key: "browser",
        about: "this-mac",
        fact: 'Open "Brave Browser Beta"; "Brave Browser" is stable Brave.',
      });
      expect(yield* memory.forThread(thread, "session:0")).toContain(
        '- browser: Open "Brave Browser Beta"',
      );
      expect(yield* memory.forThread(thread, "session:0")).toBeUndefined();
      // After a compaction.
      expect(yield* memory.forThread(thread, "session:1")).toContain("## Techniques");
    }).pipe(Effect.provide(memoryLayer(true))),
  );

  it.effect("stays silent and refuses writes while off", () =>
    Effect.gen(function* () {
      const memory = yield* TandemMemory;
      expect(yield* memory.forThread(thread, "session:0")).toBeUndefined();
      const refused = yield* memory.remember({ key: "x", fact: "y" }).pipe(Effect.flip);
      expect(refused.message).toContain("turned off");
    }).pipe(Effect.provide(memoryLayer(false))),
  );
});
