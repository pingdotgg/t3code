import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as HandoffMedia from "./HandoffMedia.ts";

it.effect("checks bundle ownership before looking up the upload", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const attachmentId = createPendingAttachmentId("bundle");
    yield* owners.record(attachmentId, "client:sender");

    const failure = yield* handoffs
      .applyBundle({
        projectId: ProjectId.make("project-1"),
        repoRoot: "/unused",
        handoffId: "handoff",
        uploadOwner: "client:other",
        fenced: false,
        bundle: { attachmentId, branch: null, tip: "", snapshot: "" },
      })
      .pipe(Effect.flip);

    expect(failure).toMatchObject({
      code: "invalid_request",
      message: "Only the caller that prepared a pending upload can import it.",
    });
    expect(owners.owns(attachmentId, "client:sender")).toBe(true);
  }).pipe(
    Effect.provide(
      Layer.merge(HandoffImport.layer, PendingUploadOwners.layer).pipe(
        Layer.provide(HandoffGit.layer.pipe(Layer.provide(VcsProcess.layer))),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-" })),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.effect(
  "relinks a picture's variants, bracketed alt text and a reply with a byte order mark",
  () =>
    Effect.gen(function* () {
      const relink = yield* HandoffMedia.loadRelink;
      const picture = (dark: string, light: string, fallback: string) =>
        `<picture><source media="(prefers-color-scheme: dark)" srcset="${dark}"><source media="(prefers-color-scheme: light)" srcset="${light}"><img src="${fallback}"></picture>`;
      const targets = new Map([
        ["/tmp/dark.png", "/a/much/longer/directory/dark.png"],
        ["/tmp/light.png", "/a/much/longer/directory/light.png"],
        ["/tmp/fallback.png", "/f.png"],
      ]);
      assert.equal(
        relink(`${picture("/tmp/dark.png", "/tmp/light.png", "/tmp/fallback.png")} tail`, targets)
          .text,
        `${picture(
          "/a/much/longer/directory/dark.png",
          "/a/much/longer/directory/light.png",
          "/f.png",
        )} tail`,
      );
      assert.equal(
        relink("\uFEFFx ![arr[0]](/tmp/fallback.png) y", targets).text,
        "\uFEFFx ![arr[0]](</f.png>) y",
      );
      const written = [
        '<img alt="set src=x here" src="/tmp/fallback.png">',
        "",
        "![a `[` b](/tmp/fallback.png)",
        '![a](/tmp/fallback.png "cap \\"q\\"")',
        '<picture><source media="(prefers-color-scheme: dark)" srcset="/tmp/dark.png 2x"><img src="/tmp/fallback.png"></picture>',
        "",
        "> <p>",
        "> <img",
        '>   src="/tmp/fallback.png"',
        "> >",
      ].join("\n");
      assert.equal(
        relink(written, targets).text,
        [
          '<img alt="set src=x here" src="/f.png">',
          "",
          "![a `[` b](</f.png>)",
          '![a](</f.png> "cap \\"q\\"")',
          '<picture><source media="(prefers-color-scheme: dark)" srcset="/a/much/longer/directory/dark.png"><img src="/f.png"></picture>',
          "",
          "> <p>",
          "> <img",
          '>   src="/f.png"',
          "> >",
        ].join("\n"),
      );
      const awkward = new Map([["/tmp/fallback.png", "/R&D <x>|/f.png"]]);
      assert.equal(
        relink('![a](/tmp/fallback.png "a \\| &amp;amp;")', awkward).text,
        '![a](</R%26D %3Cx%3E%7C/f.png> "a \\| \\&amp;")',
      );
      const nested = `${"<div>".repeat(10_000)}<img src="/tmp/fallback.png">`;
      assert.doesNotThrow(() => relink(nested, targets));
    }),
);

it.effect("relinks every form an image is written in, and leaves code samples alone", () =>
  Effect.gen(function* () {
    const relink = yield* HandoffMedia.loadRelink;
    const md = [
      'Hi ![a](/tmp/shot\\(1\\).png "t") and ![b][r] ![s](</tmp/a b.png>) ![é](/tmp/%C3%A9.png)',
      "",
      "[r]: /tmp/ref.png",
      "",
      "```\n![c](/tmp/ref.png)\n```",
      "",
      '<p><img src = "/tmp/A&amp;.png" width="5"></p>',
      "",
      '<img src="/tmp/A.png"><img src="/tmp/a.png">',
      "",
      '<picture><source media="(prefers-color-scheme: dark)" srcset="/tmp/d.png"><img src="/tmp/l.png"></picture>',
      "",
      "> quote ![q](/tmp/q.png)",
    ].join("\n");
    const { chatMarkdownImageSources } = yield* Effect.promise(
      () => import("@t3tools/shared/markdownPipeline"),
    );
    const sources = chatMarkdownImageSources(md);
    const targets = new Map(sources.map((s, i) => [s, `/new/${i}.png`]));
    const { text, used } = relink(md, targets);
    assert.include(text, "```\n![c](/tmp/ref.png)\n```");
    assert.equal(used.size, targets.size);
    assert.deepEqual(
      chatMarkdownImageSources(text).filter((s) => !s.startsWith("/new/")),
      [],
    );
  }),
);
