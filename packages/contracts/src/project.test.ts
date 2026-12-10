import { assert, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";

import { ProjectFaviconPath, ReceivedProjectIcon } from "./project.ts";

const decodeFaviconPath = Schema.decodeUnknownEffect(ProjectFaviconPath);

effectIt.effect("project favicon paths accept only supported image files", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decodeFaviconPath("brand/icon.svg"), "brand/icon.svg");
    assert.strictEqual(
      yield* decodeFaviconPath("Resources/AppIcon.icns"),
      "Resources/AppIcon.icns",
    );
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath(".env")))._tag, "Failure");
  }),
);

effectIt.effect("project favicon paths keep edge whitespace in file names", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decodeFaviconPath(" logo.png"), " logo.png");
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath("   ")))._tag, "Failure");
    const shell = yield* decodeProjectShell({
      id: "project-1",
      title: "Project",
      workspaceRoot: "/tmp/project",
      defaultModelSelection: null,
      scripts: [],
      faviconPath: " logo.png",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(shell.faviconPath, " logo.png");
  }),
);
const decodeReceivedIcon = Schema.decodeUnknownEffect(ReceivedProjectIcon);
const decodeProjectShell = Schema.decodeUnknownEffect(OrchestrationProjectShell);

effectIt.effect("an icon kind from a newer server shows the default icon", () =>
  Effect.gen(function* () {
    assert.isNull(yield* decodeReceivedIcon({ kind: "image", url: "https://example.com/a.png" }));
    const shell = yield* decodeProjectShell({
      id: "project-1",
      title: "Project",
      workspaceRoot: "/tmp/project",
      defaultModelSelection: null,
      scripts: [],
      projectIcon: { kind: "image", url: "https://example.com/a.png" },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.isNull(shell.projectIcon);
    const broken = yield* Effect.exit(decodeReceivedIcon({ kind: "emoji" }));
    assert.strictEqual(broken._tag, "Failure");
  }),
);

effectIt.effect("project icons take a preset or a lowercase #rrggbb colour", () =>
  Effect.gen(function* () {
    const custom = yield* decodeReceivedIcon({ kind: "monogram", text: "KB", color: "#ff6b35" });
    assert.deepStrictEqual(custom, { kind: "monogram", text: "KB", color: "#ff6b35" });
    const preset = yield* decodeReceivedIcon({ kind: "lucide", name: "rocket", color: "rose" });
    assert.deepStrictEqual(preset, { kind: "lucide", name: "rocket", color: "rose" });
    for (const color of ["#FF6B35", "#f63", "ff6b35", "chartreuse"]) {
      const exit = yield* Effect.exit(decodeReceivedIcon({ kind: "lucide", name: "x", color }));
      assert.strictEqual(exit._tag, "Failure", color);
    }
  }),
);
