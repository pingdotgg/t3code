import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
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

it.effect("relinks the images a reply shows and leaves the rest of its text alone", () =>
  Effect.gen(function* () {
    const relink = yield* HandoffMedia.loadRelink;
    const targets = new Map([
      ["/tmp/shot.png", "/Users/Jo Doe/shot.png"],
      ["/tmp/clip.mp4#t=30,45&track=a", "/Users/Jo Doe/clip.mp4"],
      ["/tmp/logo.svg#logo", "/Users/Jo Doe/logo.svg"],
      ["/tmp/dark.png", "/Users/Jo Doe/a/longer/folder/dark.png"],
      ["/tmp/light.png", "/Users/Jo Doe/a/longer/folder/light.png"],
    ]);
    const picture = (dark: string, light: string, fallback: string) =>
      `<picture><source media="(prefers-color-scheme: dark)" srcset="${dark}"><source media="(prefers-color-scheme: light)" srcset="${light}"><img src="${fallback}"></picture>`;
    const rows = [
      [
        '![arr[0]](/tmp/shot.png "Login") tail',
        '![arr[0]](</Users/Jo%20Doe/shot.png> "Login") tail',
      ],
      [
        "![a][shot]\n\n[shot]: /tmp/shot.png",
        "![a](</Users/Jo%20Doe/shot.png>)\n\n[shot]: /tmp/shot.png",
      ],
      [
        picture("/tmp/dark.png", "/tmp/light.png", "/tmp/shot.png"),
        picture(
          "/Users/Jo%20Doe/a/longer/folder/dark.png",
          "/Users/Jo%20Doe/a/longer/folder/light.png",
          "/Users/Jo%20Doe/shot.png",
        ),
      ],
      [
        '![clip](/tmp/clip.mp4#t=30,45&track=a) <img src="/tmp/logo.svg#logo">',
        '![clip](</Users/Jo%20Doe/clip.mp4#t=30,45&amp;track=a>) <img src="/Users/Jo%20Doe/logo.svg#logo">',
      ],
      ["```\n![a](/tmp/shot.png)\n```", "```\n![a](/tmp/shot.png)\n```"],
      ["![gone](/tmp/gone.png)", "![gone](/tmp/gone.png)"],
    ] as const;
    for (const [written, expected] of rows) {
      expect(relink(written, targets).text).toBe(expected);
    }
  }),
);
