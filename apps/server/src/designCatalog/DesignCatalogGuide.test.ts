import { describe, expect, it } from "@effect/vitest";

import { excerptGuide, parseGuide, renderGuide } from "./DesignCatalogGuide.ts";
import { guideMarkdown } from "./DesignCatalogFixtures.testkit.ts";

const revision = "b".repeat(40);
const path = "guides/references/1000000001/DESIGN.md";
const parsed = parseGuide(guideMarkdown("1000000001"), revision, path);

describe("DesignCatalog guide", () => {
  it("drops the nav line, thumbnails and the image-only section", () => {
    const { text } = renderGuide(parsed, true);
    expect(text).not.toContain("<img");
    expect(text).not.toContain("[Open UI]");
    expect(text).not.toContain("Image references");
    expect(text.startsWith("# Shots 1000000001 · Orbit Plan Sheet Expand")).toBe(true);
  });

  it("decodes entities", () => {
    expect(renderGuide(parsed, false).text).toContain("It's released & settles.");
  });

  it("pins relative links to the revision: pages on GitHub, files as raw bytes", () => {
    const { text } = renderGuide(parsed, true);
    expect(text).toContain(
      `[Play recording](https://raw.githubusercontent.com/21ar/open-ui/${revision}/library/by-app/Orbit/shots/0393/video.mp4)`,
    );
    expect(text).not.toContain("](../");
  });

  it("keeps the sections that decide an implementation unless full is asked for", () => {
    const concise = renderGuide(parsed, false).text;
    expect(concise).toContain("## Behavior");
    expect(concise).toContain("## Implementation checks");
    expect(concise).not.toContain("Video observations");
    expect(renderGuide(parsed, true).text).toContain("Video observations");
  });

  it("cuts long guides on a line and says so", () => {
    const long = parseGuide(
      `# T\n\n## Behavior\n${"A line of behavior text.\n".repeat(600)}`,
      revision,
      path,
    );
    const rendered = renderGuide(long, false);
    expect(rendered.truncated).toBe(true);
    expect(rendered.text.length).toBeLessThanOrEqual(5_010);
    expect(rendered.text.endsWith("…")).toBe(true);
  });

  it("excerpts the behavior and the first two checks", () => {
    expect(excerptGuide(parsed)).toEqual({
      behavior: "Dragging the handle lifts the sheet. It's released & settles.",
      checks: [
        "Keep the sheet anchored to the bottom edge while it settles.",
        "Offer a button that dismisses it.",
      ],
    });
  });
});
