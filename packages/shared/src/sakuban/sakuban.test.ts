import { describe, expect, it } from "vite-plus/test";
import {
  alignmentTargets,
  buildColumns,
  buildSpecContinuationMessage,
  buildWorkspace,
  cardLights,
  columnNeighbor,
  compileContext,
  contextDrift,
  diffCompiledContexts,
  hashText,
  insertSection,
  listProposals,
  merge,
  moveSection,
  parseChapter,
  parseCompiledContextPrompt,
  relocateSection,
  replaceSectionSource,
  resolveLink,
  resolveMerge,
  setSectionStatus,
  shiftSectionLevel,
  withChildSlot,
} from "./index.ts";

describe("sakuban parse", () => {
  it("parses frontmatter, headings, markers, legacy card markers, wikilinks, BOM, CRLF, and fenced blocks", () => {
    const content = [
      "\ufeff---",
      "title: Architecture",
      "context: always",
      "---",
      "",
      "Chapter preamble with [[02-auth#login]].",
      "",
      '# Overview <!-- section:id="overview" status="ready" -->',
      "Intro referencing [[#details]] and `[[ignored#code]]`.",
      "",
      "```markdown",
      "# Not a heading",
      "[[not-a-link]]",
      "```",
      "",
      '## Details <!-- card:id="details" status="in-progress" context="always" -->',
      "Body text.",
    ].join("\r\n");

    const chapter = parseChapter({ path: "01-arch.md", content });
    expect(chapter.title).toBe("Architecture");
    expect(chapter.eol).toBe("\r\n");
    expect(chapter.bomLength).toBe(1);
    expect(chapter.pinned).toBe(true);
    expect(chapter.preambleLinks).toEqual([
      { chapter: "02-auth", sectionId: "login", label: null },
    ]);
    expect(chapter.sections).toHaveLength(2);

    const [overview, details] = chapter.sections;
    expect(overview?.id).toBe("overview");
    expect(overview?.status).toBe("ready");
    expect(overview?.links).toEqual([{ chapter: null, sectionId: "details", label: null }]);
    expect(details?.id).toBe("details");
    expect(details?.marker?.prefix).toBe("card");
    expect(details?.status).toBe("in-progress");
    expect(details?.pinned).toBe(true);
    expect(details?.parentId).toBe("overview");
    expect(details?.depth).toBe(1);
  });

  it("ignores headings inside unclosed fences", () => {
    const chapter = parseChapter({
      path: "01-test.md",
      content: "# First\n\n```\n## Inside unclosed fence\n",
    });
    expect(chapter.sections.map((s) => s.title)).toEqual(["First"]);
  });
});

describe("sakuban edit", () => {
  it("supports lossless replace, status update, insert, move, shift, and relocate", () => {
    const initial = [
      "# Alpha",
      "Alpha body.",
      "",
      "## Beta",
      "Beta body.",
      "",
      "## Gamma",
      "Gamma body.",
      "",
    ].join("\n");
    const chapter = parseChapter({ path: "01-spec.md", content: initial });
    const beta = chapter.sections[1]!;
    const gamma = chapter.sections[2]!;

    const replaced = replaceSectionSource(chapter, beta, "## Beta Revised\nUpdated body.");
    expect(replaced).toContain('## Beta Revised <!-- section:id="beta" -->\nUpdated body.');
    expect(replaced).toContain("# Alpha\nAlpha body.");

    const withStatus = setSectionStatus(chapter, beta, "done");
    expect(withStatus).toContain('## Beta <!-- section:id="beta" status="done" -->');

    const inserted = insertSection(chapter, { after: gamma, asChild: true, title: "Delta" });
    expect(inserted.content).toContain("### Delta");

    const moved = moveSection(chapter, gamma, "up");
    expect(moved).not.toBeNull();
    expect(moved!.indexOf("## Gamma")).toBeLessThan(moved!.indexOf("## Beta"));

    const demoted = shiftSectionLevel(chapter, gamma, 1);
    expect(demoted).toContain("### Gamma");

    const relocated = relocateSection(chapter, gamma, beta, "child");
    expect("refused" in relocated).toBe(false);
    if (!("refused" in relocated)) {
      const reparsed = parseChapter({ path: "01-spec.md", content: relocated.content });
      const movedGamma = reparsed.sections.find((s) => s.title === "Gamma");
      expect(movedGamma?.level).toBe(3);
      expect(movedGamma?.parentId).toBe("beta");
    }
  });
});

describe("sakuban context & drift", () => {
  it("compiles deterministic context, handles tag collisions, detects drift, and formats continuation", () => {
    const fileA = {
      path: "01-core.md",
      content: ["---", "context: always", "---", "# Rules", "Always validate inputs."].join("\n"),
      hash: hashText("a"),
      mtimeMs: 1,
    };
    const fileB = {
      path: "02-feature.md",
      content: [
        "# Feature",
        "Parent context.",
        "",
        "## Target",
        "Uses literal <target> tag and links to [[01-core#rules]].",
        "",
        "### Subtask",
        "Child detail.",
      ].join("\n"),
      hash: hashText("b"),
      mtimeMs: 1,
    };

    const ws1 = buildWorkspace([fileA, fileB]);
    expect(
      resolveLink(ws1, "02-feature", { chapter: "01-core", sectionId: "rules", label: null }),
    ).toEqual({
      kind: "section",
      ref: "01-core#rules",
      chapterKey: "01-core",
      sectionId: "rules",
    });

    const ctx1 = compileContext(ws1, "02-feature#target", "slice");
    expect(ctx1).not.toBeNull();
    expect(ctx1!.text).toContain("<sakuban_run-2 ");
    expect(ctx1!.text).toContain("<target-2 ");
    expect(ctx1!.coveredRefs).toEqual(["02-feature#target"]);

    const fileB2 = {
      ...fileB,
      content: fileB.content.replace("Uses literal <target> tag", "Uses updated <target> tag"),
      hash: hashText("b2"),
    };
    const ws2 = buildWorkspace([fileA, fileB2], ws1);
    const ctx2 = compileContext(ws2, "02-feature#target", "slice");
    expect(ctx2).not.toBeNull();
    expect(ctx2!.revision).not.toBe(ctx1!.revision);

    const drift = contextDrift(ctx1!.parts, ctx2!.parts);
    expect(drift).toEqual({ target: true, context: [] });

    const message = buildSpecContinuationMessage({
      sectionTitle: "Target",
      sectionRef: "02-feature#target",
      scope: "slice",
      previousRevision: ctx1!.revision,
      currentContext: ctx2!,
      changedParts: drift!,
    });
    expect(message).toContain("Target");
    expect(message).toContain("02-feature#target");
    expect(message).toContain(ctx1!.revision.slice(0, 8));
    expect(message).toContain(ctx2!.revision.slice(0, 8));
    expect(message).toContain("Uses updated <target> tag");
  });

  it("round-trips all block roles via parseCompiledContextPrompt even when body quotes </target>", () => {
    const pinnedFile = {
      path: "01-pinned.md",
      content: ["---", "context: always", "---", "# Rules", "Always validate."].join("\n"),
      hash: hashText("pinned"),
      mtimeMs: 1,
    };
    const refFile = {
      path: "02-ref.md",
      content: ["# Shared", "Shared definitions."].join("\n"),
      hash: hashText("ref"),
      mtimeMs: 1,
    };
    const targetFile = {
      path: "03-feature.md",
      content: [
        "Chapter preamble text.",
        "",
        "# Parent",
        "Parent body.",
        "",
        "## Target",
        "Quotes literal </target> closing tag and links [[02-ref#shared]].",
      ].join("\n"),
      hash: hashText("target"),
      mtimeMs: 1,
    };

    const ws = buildWorkspace([pinnedFile, refFile, targetFile]);
    const compiled = compileContext(ws, "03-feature#target", "slice");
    expect(compiled).not.toBeNull();
    expect(compiled!.text).toContain("<sakuban_run-2 ");

    const parsed = parseCompiledContextPrompt(compiled!.text);
    expect(parsed).not.toBeNull();
    expect(parsed!.targetRef).toBe("03-feature#target");
    expect(parsed!.scope).toBe("slice");
    expect(parsed!.revision).toBe(compiled!.revision);
    expect(parsed!.blocks.map((b) => b.role)).toEqual([
      "pinned",
      "preamble",
      "lineage",
      "reference",
      "target",
    ]);
    expect(parsed!.blocks.find((b) => b.role === "target")?.text).toContain(
      "Quotes literal </target> closing tag",
    );
  });

  it("diffCompiledContexts reports only target removed on deletion and 0 false changes on chapter rename", () => {
    const pinnedFile = {
      path: "01-pinned.md",
      content: ["---", "context: always", "---", "# Rules", "Keep invariant."].join("\n"),
      hash: hashText("pinned"),
      mtimeMs: 1,
    };
    const chapterV1 = {
      path: "02-auth.md",
      content: [
        "Auth preamble.",
        "",
        '# Auth <!-- section:id="auth" -->',
        "Parent body.",
        "",
        '## Login <!-- section:id="login-marker" -->',
        "Login body.",
      ].join("\n"),
      hash: hashText("auth-v1"),
      mtimeMs: 1,
    };
    const wsBefore = buildWorkspace([pinnedFile, chapterV1]);

    const chapterDeleted = {
      ...chapterV1,
      content: ["Auth preamble.", "", '# Auth <!-- section:id="auth" -->', "Parent body."].join(
        "\n",
      ),
      hash: hashText("auth-deleted"),
    };
    const wsDeleted = buildWorkspace([pinnedFile, chapterDeleted]);
    const deletedDiff = diffCompiledContexts(wsBefore, wsDeleted, "02-auth#login-marker", "slice");
    expect(deletedDiff.targetMissing).toBe(true);
    expect(deletedDiff.resolvedSectionRef).toBeNull();
    expect(deletedDiff.changes).toHaveLength(1);
    expect(deletedDiff.changes[0]?.role).toBe("target");
    expect(deletedDiff.changes[0]?.kind).toBe("removed");

    const chapterRenamed = {
      ...chapterV1,
      path: "02-identity.md",
    };
    const wsRenamed = buildWorkspace([pinnedFile, chapterRenamed]);
    const renamedDiff = diffCompiledContexts(wsBefore, wsRenamed, "02-auth#login-marker", "slice");
    expect(renamedDiff.targetMissing).toBe(false);
    expect(renamedDiff.resolvedSectionRef).toBe("02-identity#login-marker");
    expect(renamedDiff.changes).toEqual([]);
  });
});

describe("sakuban merge & proposals", () => {
  it("merges non-overlapping edits cleanly and resolves overlapping conflicts", () => {
    const base = ["line 1", "line 2", "line 3"].join("\n");
    const mine = ["line 1 edited", "line 2", "line 3"].join("\n");
    const theirs = ["line 1", "line 2", "line 3 edited"].join("\n");

    const clean = merge(base, mine, theirs);
    expect(clean).toEqual({
      clean: true,
      text: ["line 1 edited", "line 2", "line 3 edited"].join("\n"),
    });

    const conflictMine = ["line 1", "mine 2", "line 3"].join("\n");
    const conflictTheirs = ["line 1", "theirs 2", "line 3"].join("\n");
    const conflicted = merge(base, conflictMine, conflictTheirs);
    expect(conflicted.clean).toBe(false);
    if (!conflicted.clean) {
      expect(conflicted.conflicts).toHaveLength(1);
    }
    expect(resolveMerge(base, conflictMine, conflictTheirs, ["both"])).toBe(
      ["line 1", "mine 2", "theirs 2", "line 3"].join("\n"),
    );
  });

  it("extracts section change and addition proposals", () => {
    const base = "# Intro\nOld body.\n";
    const proposed = "# Intro\nNew body.\n\n## Added\nExtra section.\n";
    const result = listProposals([{ path: "01-intro.md", base, proposed }], () => base);
    expect(result.beyond).toEqual([]);
    expect(result.proposals.map((p) => p.kind)).toEqual(["change", "add"]);
    expect(result.proposals[0]?.key).toBe("01-intro.md#intro");
    expect(result.proposals[1]?.key).toBe("01-intro.md#added");
  });
});

describe("sakuban columns", () => {
  it("builds columns, child slots, neighbors, card lights, and alignment targets", () => {
    const ws = buildWorkspace([
      {
        path: "01-doc.md",
        content: ["# Root", "## Child A", "### Grandchild", "## Child B"].join("\n"),
        hash: hashText("doc"),
        mtimeMs: 1,
      },
    ]);

    const columns = buildColumns(ws);
    expect(columns).toHaveLength(3);
    expect(columns[0]?.groups[0]?.sections.map((s) => s.id)).toEqual(["root"]);
    expect(columns[1]?.groups[0]?.sections.map((s) => s.id)).toEqual(["child-a", "child-b"]);
    expect(columns[2]?.groups[0]?.sections.map((s) => s.id)).toEqual(["grandchild"]);

    const withSlot = withChildSlot(columns, ws, "01-doc#child-b");
    expect(withSlot[2]?.groups.some((g) => g.slot === "01-doc#child-b")).toBe(true);

    expect(columnNeighbor(ws, "01-doc#child-a", "down")).toBe("01-doc#child-b");
    expect(columnNeighbor(ws, "01-doc#child-b", "up")).toBe("01-doc#child-a");

    const lights = cardLights(ws, "01-doc#child-a");
    expect(lights.get("01-doc#root")).toBe("lineage");
    expect(lights.get("01-doc#child-a")).toBe("selected");
    expect(lights.get("01-doc#child-b")).toBe("near");
    expect(lights.get("01-doc#grandchild")).toBe("within");

    const targets = alignmentTargets(ws, "01-doc#child-a");
    expect(targets.get(0)).toEqual(["01-doc#root"]);
    expect(targets.get(1)).toEqual(["01-doc#child-a"]);
    expect(targets.get(2)).toEqual(["01-doc#grandchild"]);
  });
});
