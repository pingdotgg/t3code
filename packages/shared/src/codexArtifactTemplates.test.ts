import { describe, expect, it } from "vite-plus/test";

import {
  codexArtifactTemplatePromptToAppend,
  resolveCodexArtifactTemplate,
  type CodexArtifactTemplate,
} from "./codexArtifactTemplates.ts";

const HELLO_WORLD_TEMPLATE: CodexArtifactTemplate = {
  artifactKind: "document",
  displayName: "Hello World",
  skillDirectory: "/Users/test/.codex/skills/artifact-template-hello-world",
  skillName: "artifact-template-hello-world",
};

describe("resolveCodexArtifactTemplate", () => {
  it("accepts the template metadata emitted by Codex", () => {
    expect(
      resolveCodexArtifactTemplate({
        artifact_kind: "document",
        display_name: "  Hello World  ",
        skill_directory: "/Users/test/.codex/skills/artifact-template-hello-world",
        skill_name: "artifact-template-hello-world",
      }),
    ).toEqual(HELLO_WORLD_TEMPLATE);
  });

  it.each([
    String.raw`C:\Users\test\.codex\skills\artifact-template-hello-world`,
    String.raw`\\server\share\artifact-template-hello-world`,
    "//server/share/artifact-template-hello-world",
  ])("accepts absolute Windows skill directories: %s", (skillDirectory) => {
    expect(
      resolveCodexArtifactTemplate({
        artifact_kind: "image",
        display_name: "Reference image",
        gallery_kind: "product-design",
        skill_directory: skillDirectory,
        skill_name: "artifact-template-reference-image",
      }),
    ).toMatchObject({
      artifactKind: "image",
      galleryKind: "product-design",
      skillDirectory,
    });
  });
});

describe("codexArtifactTemplatePromptToAppend", () => {
  const prompt = "Create a document using this $artifact-template-hello-world about…";

  it("adds the prompt once", () => {
    const draft = "Write about otters";
    expect(codexArtifactTemplatePromptToAppend(draft, HELLO_WORLD_TEMPLATE)).toBe(prompt);
    expect(
      codexArtifactTemplatePromptToAppend(`${draft} ${prompt}`, HELLO_WORLD_TEMPLATE),
    ).toBeNull();
  });

  it.each([prompt, `${prompt}\n`, `Notes\n\n${prompt}`])(
    "does not append the same final prompt twice: %s",
    (draft) => {
      expect(codexArtifactTemplatePromptToAppend(draft, HELLO_WORLD_TEMPLATE)).toBeNull();
    },
  );

  it("does not mistake text containing the prompt for a final prompt", () => {
    const draft = `${prompt}\nAdditional instructions`;
    expect(codexArtifactTemplatePromptToAppend(draft, HELLO_WORLD_TEMPLATE)).toBe(prompt);
  });
});
