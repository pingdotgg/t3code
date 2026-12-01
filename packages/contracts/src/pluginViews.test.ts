import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  pluginViewFields,
  readPluginSetting,
  resolvePluginFileRenderer,
  resolvePluginThreadDetail,
} from "./pluginViews.ts";

const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.String,
    contributes: Schema.Struct(pluginViewFields),
  }),
);
const manifest = {
  apiVersion: 1,
  id: "third-party.release-review",
  name: "Release Review",
  version: "1",
  contributes: {
    fileRenderers: [{ extension: ".reviewnotes", renderer: "markdown" }],
    settingsFields: [
      {
        id: "review-label",
        label: "Review label",
        scope: "environment",
        kind: "text",
        default: "",
      },
      {
        id: "show-preview",
        label: "Show preview",
        scope: "device",
        kind: "boolean",
        default: true,
      },
    ],
    threadDetails: [
      {
        id: "review-branch",
        label: "Review branch",
        value: "branch",
        visibility: "saved",
        order: -5,
      },
    ],
  },
};

describe("declarative plugin views", () => {
  it("accepts arbitrary plugin IDs and matches extensions case-insensitively", () => {
    const { fileRenderers = [] } = decode(manifest).contributes ?? {};
    expect(resolvePluginFileRenderer("notes/Release.REVIEWNOTES", fileRenderers)).toBe("markdown");
    expect(
      resolvePluginFileRenderer("notes/release.reviewnotes.exe", fileRenderers),
    ).toBeUndefined();
  });

  it("rejects executable renderers, duplicate selectors, and mismatched defaults", () => {
    expect(() =>
      decode({
        ...manifest,
        contributes: { fileRenderers: [{ extension: ".review", renderer: "javascript" }] },
      }),
    ).toThrow();
    expect(() =>
      decode({
        ...manifest,
        contributes: {
          fileRenderers: [
            ...manifest.contributes.fileRenderers,
            ...manifest.contributes.fileRenderers,
          ],
        },
      }),
    ).toThrow();
    expect(() =>
      decode({
        ...manifest,
        contributes: {
          settingsFields: [{ ...manifest.contributes.settingsFields[0], default: false }],
        },
      }),
    ).toThrow();
  });

  it("validates stored values and filters thread details for the current thread", () => {
    const { settingsFields, threadDetails } = decode(manifest).contributes!;
    expect(readPluginSetting(settingsFields![0]!, ":Release")).toBe("Release");
    expect(readPluginSetting(settingsFields![0]!, "true")).toBe("");
    expect(readPluginSetting(settingsFields![1]!, "false")).toBe(false);
    expect(readPluginSetting(settingsFields![1]!, "null")).toBe(true);
    const context = { projectName: "Test", branch: "main", worktreePath: null, saved: true };
    expect(resolvePluginThreadDetail(threadDetails![0]!, context)).toBe("main");
    expect(
      resolvePluginThreadDetail(threadDetails![0]!, { ...context, saved: false }),
    ).toBeUndefined();
  });
});
