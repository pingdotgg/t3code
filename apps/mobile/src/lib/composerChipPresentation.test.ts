import { ComposerContextId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { contextChipAccent, contextChipPresentation } from "./composerChipPresentation";
import { enrichedContextLinkPresentation } from "./enrichedLinkPresentation";
import { getMobileThemeVariables } from "./mobileTheme";

describe("contextChipAccent", () => {
  it("uses the highest-contrast foreground for Slack on a surface capped below 5:1", () => {
    const theme = getMobileThemeVariables("t3-code", "light", {
      "--color-user-bubble": "#777777",
      "--color-thread-canvas": "#777777",
      "--color-composer-surface": "#777777",
      "--color-user-bubble-foreground": "#000000",
      "--color-md-body": "#000000",
      "--color-foreground": "#000000",
    });
    const { accent } = contextChipPresentation("slack");
    expect(contextChipAccent(accent, theme, "#000000")).toBe("#000000");
  });
});

describe("contextChipPresentation", () => {
  it("draws a note record with the notebook-pen icon and gold accent", () => {
    expect(contextChipPresentation("note", { kind: "note" })).toEqual({
      accent: "#d9a520",
      icon: "notebook-pen",
    });
  });

  it("draws Slack with the Slack icon and the web palette's raspberry accent", () => {
    expect(contextChipPresentation("slack")).toEqual({ accent: "#c25485", icon: "slack" });
  });
});

describe("sent note chip presentation", () => {
  const href = "t3-context://v1/note/release-checklist";
  const note = {
    version: 1,
    kind: "note",
    contextId: ComposerContextId.make("release-checklist"),
    label: "Tighten the release checklist",
    payload: { title: "Tighten the release checklist", repository: "acme/widgets" },
  } as const;

  it("decorates the note link without overriding its title", () => {
    expect(enrichedContextLinkPresentation(href, [note])).toStrictEqual({
      accent: "#d9a520",
      icon: { kind: "chip", name: "notebook-pen" },
    });
  });

  it.each([
    { name: "empty", records: [] },
    { name: "unmatched", records: [{ ...note, contextId: ComposerContextId.make("other-note") }] },
  ])("uses the unavailable glyph when the record list is $name", ({ records }) => {
    expect(enrichedContextLinkPresentation(href, records)).toStrictEqual({
      icon: { kind: "chip", name: "circle-dashed" },
    });
  });

  it("leaves a malformed note link without chip presentation", () => {
    expect(enrichedContextLinkPresentation("t3-context://v1/note/", [note])).toBeUndefined();
  });
});
