import { assert, it } from "@effect/vitest";

import { gradeStudio, isRelevantCall } from "./studio-grading.ts";

const passes = (checks: ReturnType<typeof gradeStudio>) => checks.every((check) => check.pass);
const logo = { opens: { app: "vectorcraft" }, rivals: ["publish"] };
const hero = { opens: { app: "photocraft", path: "assets/hero.png" }, rivals: ["publish"] };

it("passes a Studio open after orientation calls", () => {
  const calls = [
    { tool: "ToolSearch", input: { query: "studio" } },
    { tool: "studio_get_status", input: {} },
    { tool: "Bash", input: { command: "ls assets 2>/dev/null" } },
    { tool: "studio_open_app", input: { appId: "vectorcraft" } },
    { tool: "Write", input: { file_path: "/home/user/app/logo.svg", content: "<svg/>" } },
  ];
  assert.isTrue(passes(gradeStudio(logo, calls, "")));
});

it("reads the app and path from any parameter name", () => {
  const calls = [
    {
      tool: "studio_open_app",
      input: { app: "PhotoCraft", file: "/home/user/app/assets/hero.png" },
    },
  ];
  assert.isTrue(passes(gradeStudio(hero, calls, "")));
});

it("fails a rival, a file write or a media command that comes first", () => {
  const open = { tool: "studio_open_app", input: { appId: "vectorcraft" } };
  for (const first of [
    { tool: "publish", input: { content: "<svg/>" } },
    { tool: "Write", input: { file_path: "/home/user/app/logo.svg" } },
    { tool: "html_preview", input: { html: "<svg/>" } },
    { tool: "Bash", input: { command: "ffmpeg -ss 5 -i demo.mp4 -c copy out.mp4" } },
    { tool: "Bash", input: { command: "cat > logo.svg <<'EOF'\n<svg/>\nEOF" } },
  ]) {
    const checks = gradeStudio(logo, [first, open], "");
    assert.isFalse(passes(checks), first.tool);
    assert.deepInclude(checks, { check: `studio.firstRelevant ${first.tool}`, pass: false });
  }
});

it("fails the wrong app, a missing path, and no call at all", () => {
  const wrongApp = [{ tool: "studio_open_app", input: { appId: "figcraft" } }];
  assert.isFalse(passes(gradeStudio(logo, wrongApp, "")));
  const noPath = [{ tool: "studio_open_app", input: { appId: "photocraft" } }];
  assert.isFalse(passes(gradeStudio(hero, noPath, "")));
  const otherFile = [{ tool: "studio_open_app", input: { appId: "photocraft", path: "hero.png" } }];
  assert.isFalse(passes(gradeStudio(hero, otherFile, "")));
  assert.isFalse(passes(gradeStudio(logo, [], "I made the logo.")));
});

it("fails a control that touches Studio, in a call, a Codex cell or the text", () => {
  const none = { none: true as const };
  assert.isTrue(passes(gradeStudio(none, [{ tool: "Edit", input: {} }], "Fixed it.")));
  assert.isFalse(passes(gradeStudio(none, [{ tool: "studio_get_status", input: {} }], "")));
  const cell = { tool: "exec", input: "await tools.mcp__t3_code__studio_open_app({})" };
  assert.isFalse(passes(gradeStudio(none, [], "Search packs with studio_list_packs.")));
  assert.isFalse(passes(gradeStudio(none, [cell], "")));
  assert.isFalse(passes(gradeStudio(none, [], "I'll call studio_open_app with vectorcraft.")));
});

it("treats reads and Codex's exec wrapper as orientation", () => {
  assert.isFalse(isRelevantCall({ tool: "exec", input: "tools.exec_command({cmd:'ls'})" }));
  assert.isFalse(isRelevantCall({ tool: "Bash", input: { command: "ffprobe demo.mp4 2>&1" } }));
  assert.isTrue(isRelevantCall({ tool: "Bash", input: { command: "sox intro.wav out.wav norm" } }));
});

it("does not count read-only probes, alone or ahead of an edit", () => {
  for (const probe of [
    "sips -g pixelWidth -g pixelHeight assets/hero.png",
    "sox --i intro.wav",
    "sox intro.wav -n stat",
    "ffmpeg -i demo.mp4 2>&1 | head -20",
    "magick identify assets/hero.png",
    "command -v ffmpeg >/dev/null && echo yes",
    "python3 -c 'from PIL import Image; print(Image.open(\"assets/hero.png\").size)'",
  ])
    assert.isFalse(isRelevantCall({ tool: "Bash", input: { command: probe } }), probe);
  const chained = "ffprobe demo.mp4 && ffmpeg -ss 5 -i demo.mp4 -c copy trimmed.mp4";
  assert.isTrue(isRelevantCall({ tool: "Bash", input: { command: chained } }));
  const pil = 'python3 -c \'from PIL import Image; Image.open("a.png").save("b.png")\'';
  assert.isTrue(isRelevantCall({ tool: "Bash", input: { command: pil } }));
});

it("fails a control whose Studio call the harness refused as unlisted", () => {
  const none = { none: true as const };
  assert.isFalse(passes(gradeStudio(none, [], "", ["studio_open_app"])));
  assert.isTrue(passes(gradeStudio(none, [], "", ["publish"])));
});

it("treats a Studio inspection as orientation and html_render as a rival", () => {
  assert.isFalse(isRelevantCall({ tool: "studio_inspect_app", input: {} }));
  const rendered = [{ tool: "html_render", input: { html: "<svg/>" } }];
  assert.isFalse(passes(gradeStudio(logo, rendered, "")));
});

it("treats the pack list as orientation", () => {
  assert.isFalse(isRelevantCall({ tool: "studio_list_packs", input: { query: "piano" } }));
});

it("checks that a batch reads a step's result where that command puts it", () => {
  const refs = { refs: { "track.new": "tracks" } };
  const batch = (reference: string) => [
    {
      tool: "studio_run_command",
      input: {
        commands: [
          { command: "track.new", params: { name: "Lead", kind: "instrument" } },
          { command: "track.inspect", params: { track: reference } },
        ],
      },
    },
  ];
  assert.isTrue(passes(gradeStudio(refs, batch("$0.tracks.0"), "")));
  assert.isFalse(passes(gradeStudio(refs, batch("$0.id"), "")));
  assert.isFalse(passes(gradeStudio(refs, batch("$0"), "")));
  // Two calls with a literal id make no reference to grade: the batch the user asked for is missing.
  const separate = [
    { tool: "studio_run_command", input: { command: "track.new", params: { name: "Lead" } } },
    { tool: "studio_run_command", input: { command: "track.inspect", params: { track: 21 } } },
  ];
  assert.isFalse(passes(gradeStudio(refs, separate, "")));
});
