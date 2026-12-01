import { describe, expect, it } from "vite-plus/test";

import { claudeArtifactFromToolItem, claudeArtifactReferencesEqual } from "./claudeArtifact.ts";

const URL = "https://claude.ai/artifact/1qDjHfddKeKXwhCaGKyk5Z";
const published = `Published /tmp/scratch/plan-reglages.html at ${URL} (Version 1, version id 1796-811c) Icon: "design".`;
const publish = (output: unknown, input: Record<string, unknown> = {}) =>
  claudeArtifactFromToolItem({
    toolName: "Artifact",
    input: { file_path: "/tmp/scratch/plan-reglages.html", ...input },
    output,
  });

describe("claudeArtifactFromToolItem", () => {
  it("reads the page a publish just made, from every output shape the adapter stores", () => {
    const expected = { url: URL, title: "Plan reglages" };
    expect(publish(published)).toEqual(expected);
    expect(publish([{ type: "text", text: published }])).toEqual(expected);
    expect(publish({ content: [{ type: "text", text: published }] })).toEqual(expected);
    expect(publish({ result: { content: [{ type: "text", text: published }] } })).toEqual(expected);
  });

  it("names the page from the tool's own title and description before the file name", () => {
    expect(
      publish(published, { title: "  Plan\n des réglages ", description: "Trois sections." }),
    ).toEqual({
      url: URL,
      title: "Plan des réglages",
      description: "Trois sections.",
    });
    expect(publish(published, { file_path: "C:\\scratch\\cost-report.v2.html" })?.title).toBe(
      "Cost report.v2",
    );
    expect(publish(published, { file_path: undefined })?.title).toBe("Artifact");
    expect(publish(published, { file_path: "/tmp/.html" })?.title).toBe("Artifact");
  });

  it("accepts the code-session URL form and a URL that ends the output or sits before punctuation", () => {
    const code = "https://claude.ai/code/artifact/0a1b2c3d-4e5f-6789-abcd-ef0123456789";
    expect(publish(`Published a.html at ${code}`)?.url).toBe(code);
    expect(publish(`Published a.html at ${URL}.`)?.url).toBe(URL);
    expect(publish(`Published a.html at ${URL})`)?.url).toBe(URL);
  });

  it("ignores everything that is not a finished publish", () => {
    for (const input of [
      { action: "list" },
      { action: "read" },
      { action: "delete" },
      { asset: true },
    ]) {
      expect(publish(published, input)).toBeUndefined();
    }
    expect(publish(`Rejected: a newer version exists at ${URL}`)).toBeUndefined();
    expect(publish(`Published a.html at https://evil.example/artifact/abc`)).toBeUndefined();
    expect(
      publish(`Published a.html at https://claude.ai.evil.example/artifact/abc`),
    ).toBeUndefined();
    expect(publish(undefined)).toBeUndefined();
    expect(publish("")).toBeUndefined();
    expect(
      claudeArtifactFromToolItem({ toolName: "Read", input: {}, output: published }),
    ).toBeUndefined();
    expect(
      claudeArtifactFromToolItem({ toolName: null, input: {}, output: published }),
    ).toBeUndefined();
    expect(
      claudeArtifactFromToolItem({ toolName: "Artifact", input: "x", output: published }),
    ).toBeUndefined();
  });

  it("refuses an id longer than any real one instead of cutting it short", () => {
    expect(publish(`Published a.html at https://claude.ai/artifact/${"a".repeat(128)}`)?.url).toBe(
      `https://claude.ai/artifact/${"a".repeat(128)}`,
    );
    expect(
      publish(`Published a.html at https://claude.ai/artifact/${"a".repeat(129)}`),
    ).toBeUndefined();
  });

  it("looks only at the start of a very long output, and at a bounded depth", () => {
    expect(publish(`${published}${"x".repeat(50_000)}`)?.url).toBe(URL);
    expect(publish(`${"x".repeat(9_000)}\n${published}`)).toBeUndefined();
    let nested: unknown = published;
    for (let depth = 0; depth < 10; depth++) nested = { content: nested };
    expect(publish(nested)).toBeUndefined();
  });

  it("never ends a title or description on half of an emoji", () => {
    const title = `${"a".repeat(119)}🚀 report`;
    expect(publish(published, { title })?.title).toBe("a".repeat(119));
    expect(publish(published, { title: "a".repeat(118) + "🚀 x" })?.title).toBe(
      `${"a".repeat(118)}🚀`,
    );
    expect(publish(published, { description: `${"b".repeat(399)}🚀` })?.description).toBe(
      "b".repeat(399),
    );
  });
});

describe("claudeArtifactReferencesEqual", () => {
  it("compares every field", () => {
    const base = { url: URL, title: "A" };
    expect(claudeArtifactReferencesEqual(base, { ...base })).toBe(true);
    expect(claudeArtifactReferencesEqual(base, { ...base, title: "B" })).toBe(false);
    expect(claudeArtifactReferencesEqual(base, { ...base, description: "d" })).toBe(false);
  });
});
