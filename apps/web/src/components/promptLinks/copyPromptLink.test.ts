import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextId } from "@t3tools/contracts/composerContext";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { parseNewThreadLink } from "@t3tools/client-runtime/prompt-links";
import { describe, expect, it } from "vite-plus/test";

import { useComposerDraftStore } from "~/composerDraftStore";

import { composerPromptLink, promptLinkRepositoryOf, promptLinkFor } from "./copyPromptLink";

describe("composerPromptLink", () => {
  it("shares a draft's context chips as their labels, as a sent message's link does", () => {
    const target = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));
    const image = formatComposerContextReference({
      kind: "image",
      contextId: "image_abc" as ComposerContextId,
      label: "screenshot.png",
    });
    useComposerDraftStore.getState().setPrompt(target, `Why does ${image} look wrong?`);

    const link = composerPromptLink({
      target,
      project: undefined,
      providers: [],
      threadModelSelection: null,
      threadStarted: false,
      withContext: false,
    });

    expect(link).not.toBeNull();
    const parsed = parseNewThreadLink(new URL(link!).search);
    expect(parsed).toMatchObject({
      ok: true,
      value: { prompt: { text: "Why does screenshot.png look wrong?" } },
    });
  });

  it("keeps the first line's indentation, as a sent message does", () => {
    const target = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-2"));
    useComposerDraftStore.getState().setPrompt(target, '    if ready:\n        print("go")\n');

    const link = composerPromptLink({
      target,
      project: undefined,
      providers: [],
      threadModelSelection: null,
      threadStarted: false,
      withContext: false,
    });

    expect(link).not.toBeNull();
    const parsed = parseNewThreadLink(new URL(link!).search);
    expect(parsed).toMatchObject({
      ok: true,
      value: { prompt: { text: '    if ready:\n        print("go")' } },
    });
  });
});

it.each(["https://forgejo.example.com:3000", "http://forgejo.example.com:443"])(
  "keeps the web port when copying a contextual link for %s",
  (base) => {
    const repository = promptLinkRepositoryOf({
      repositoryIdentity: {
        canonicalKey: "forgejo.example.com/team/app",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: `${base}/team/app.git`,
        },
      },
    });
    const link = promptLinkFor("Review", { repository, provider: null, model: null });
    const search = new URL(link!).searchParams;
    expect(search.get("repo")).toBe(`${base}/team/app`);
    expect(parseNewThreadLink(search.toString())).toMatchObject({
      ok: true,
      value: { repository: { webPort: new URL(base).port } },
    });
  },
);
