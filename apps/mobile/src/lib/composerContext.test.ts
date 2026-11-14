import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId, type OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { ComposerContextId, EnvironmentId, MessageId, ThreadId, type OrchestrationMessageContext, type ServerProviderSkill } from "@t2code/contracts";
import { collectComposerInlineTokens } from "@t2code/shared/composerInlineTokens";
import { markdownMathRanges } from "@t2code/shared/markdownMath";
import { serializeAssistantCitation } from "@t2code/shared/assistantCitations";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT, formatComposerContextReference, projectComposerContextForProvider } from "@t2code/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";
import { composerContextEditorTokens, composerSkillLabels, composerContextSendBlockReason, composerMentionPath, referencedComposerContext, uploadedComposerContext, serializeComposerMessageForServer } from "./composerContext";
import { pullRequestComposerContext } from "@t3tools/client-runtime/pull-request-agent-tasks";

const terminal = {
  version: 1 as const,
  kind: "terminal" as const,
  contextId: ComposerContextId.make("terminal-1"),
  label: "Build output",
  terminalId: "main",
  terminalLabel: "Terminal",
  lineStart: 4,
  lineEnd: 5,
  text: "build failed\nretry",
};
const image = {
  version: 1 as const,
  kind: "image" as const,
  contextId: ComposerContextId.make("image-1"),
  label: "Screenshot",
  attachmentId: "local-image",
  name: "shot.png",
  mimeType: "image/png",
  sizeBytes: 123,
};
const annotation = {
  version: 1 as const,
  kind: "preview-annotation" as const,
  contextId: ComposerContextId.make("preview-1"),
  label: "Button",
  annotationId: "button-1",
  pageUrl: "https://example.com",
  pageTitle: null,
  comment: "Keep the cart",
  targetSummary: "Button",
  styleChanges: [],
  screenshotContextId: image.contextId,
};

describe("mobile composer context", () => {
  it("blocks a context payload that exceeds the aggregate wire budget", () => {
    const record = {
      ...annotation,
      styleChangeDetails: Array.from({ length: 200 }, () => ({
        targetId: "element",
        selector: null,
        property: "content",
        previousValue: "x".repeat(8_000),
        value: "y".repeat(8_000),
      })),
    };
    expect(composerContextSendBlockReason({ version: 1, records: [record] })).toBeNull();
    expect(
      composerContextSendBlockReason({
        version: 1,
        records: Array.from({ length: 6 }, (_, index) => ({
          ...record,
          contextId: ComposerContextId.make(`preview-${index}`),
        })),
      }),
    ).toContain("too much context");
  });

  it("opens the full file path from bare, quoted, and canonical mentions", () => {
    expect(composerMentionPath("@src/Checkout.tsx")).toBe("src/Checkout.tsx");
    expect(composerMentionPath('@"src/My Checkout.tsx"')).toBe("src/My Checkout.tsx");
    expect(composerMentionPath("[Checkout.tsx](src/Checkout.tsx)")).toBe("src/Checkout.tsx");
    const mention = {
      version: 1 as const,
      kind: "mention" as const,
      contextId: ComposerContextId.make("mention-1"),
      label: "Checkout.tsx",
      path: "src/Checkout.tsx",
    };
    expect(
      composerMentionPath(formatComposerContextReference(mention), {
        version: 1,
        records: [mention],
      }),
    ).toBe("src/Checkout.tsx");
    expect(composerMentionPath(formatComposerContextReference(mention))).toBeNull();
    expect(composerMentionPath("$playwright")).toBeNull();
    expect(
      composerMentionPath(formatComposerContextReference(terminal), {
        version: 1,
        records: [terminal],
      }),
    ).toBeNull();
  });

  it("keeps exact source positions and repeated references alongside existing native tokens", () => {
    const reference = formatComposerContextReference(terminal);
    const citation = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("remote"),
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make("message"),
      text: "日本語 🚀 with @file.ts and $HOME",
      start: 0,
      end: 33,
      prefix: "",
      suffix: "",
    });
    const text = `Use $babysit with $disabled $agentOnly $HOME $PATH $anything $notaskill $20 $20k and [app.ts](src/app.ts) with ${reference} then ${reference} (${citation}),${citation}!`;
    const babysit: ServerProviderSkill = {
      name: "babysit",
      path: "/skills/babysit",
      enabled: true,
    };
    const disabled = { ...babysit, name: "disabled", enabled: false };
    const agentOnly = { ...babysit, name: "agentOnly", userInvocable: false };
    const skills = [babysit, disabled, agentOnly];
    const tokens = composerContextEditorTokens(
      text,
      collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
      composerSkillLabels(skills),
    );
    expect(tokens.map((token) => token.source)).toEqual([
      "$babysit",
      "[app.ts](src/app.ts)",
      reference,
      reference,
      citation,
      citation,
    ]);
    for (const token of tokens) expect(text.slice(token.start, token.end)).toBe(token.source);
    expect(
      composerContextEditorTokens(
        text,
        collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
        composerSkillLabels([]),
      ).map((token) => token.type),
    ).toEqual(["mention", "context", "context", "citation", "citation"]);
    expect(
      composerContextEditorTokens(
        text,
        collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
        composerSkillLabels([{ ...babysit, name: "HOME" }]),
      )
        .filter((token) => token.type === "skill")
        .map((token) => token.source),
    ).toEqual(["$HOME"]);
    const promoted = [
      babysit,
      { ...disabled, enabled: true },
      { ...agentOnly, userInvocable: true },
    ];
    expect(
      composerContextEditorTokens(
        text,
        collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
        composerSkillLabels(promoted),
      )
        .filter((token) => token.type === "skill")
        .map((token) => token.source),
    ).toEqual(["$babysit", "$disabled", "$agentOnly"]);
    expect(
      composerContextEditorTokens(
        text,
        collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
        composerSkillLabels(skills),
      )
        .filter((token) => token.type === "skill")
        .map((token) => token.source),
    ).toEqual(["$babysit"]);
  });

  it("removes deleted payloads but keeps the screenshot linked to a remaining annotation", () => {
    const context: OrchestrationMessageContext = {
      version: 1,
      records: [terminal, annotation, image],
    };
    expect(
      referencedComposerContext(formatComposerContextReference(annotation), context)?.records,
    ).toEqual([annotation, image]);
    expect(referencedComposerContext("plain text", context)).toBeUndefined();
  });

  it("binds uploaded files to their wire ids and preserves terminal payloads for every provider", () => {
    const context = uploadedComposerContext(
      { version: 1, records: [terminal, image] },
      [{ id: "local-image" }],
      [{ id: "uploaded-image" }],
    );
    expect(context?.records).toEqual([terminal, { ...image, attachmentId: "uploaded-image" }]);
    const prompt = projectComposerContextForProvider({
      text: formatComposerContextReference(terminal),
      records: context!.records,
    });
    expect(prompt).toContain("4 | build failed\n5 | retry");
    expect(prompt).not.toContain('unavailable="true"');
  });
});

describe("host context compatibility", () => {
  it("sends an image-only prompt as the attachment-only prompt and keeps the image", () => {
    const context: OrchestrationMessageContext = { version: 1, records: [image] };
    const reference = formatComposerContextReference(image);
    expect(serializeComposerMessageForServer(reference, context)).toEqual({
      text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
      context,
    });
    const withProse = `${reference} what is this?`;
    expect(serializeComposerMessageForServer(withProse, context)).toEqual({
      text: withProse,
      context,
    });
  });

  it("carries the current PR diff file within the composer wire limits", () => {
    const metadata = {
      number: 42,
      title: "Fix checkout",
      url: "https://github.com/example/repo/pull/42",
      headBranch: "fix-checkout",
      baseBranch: "main",
      state: "open" as const,
      isDraft: false,
    };
    const record = pullRequestComposerContext(metadata, "pr-42", "src/checkout.ts");
    expect(record.filePath).toBe("src/checkout.ts");
    const prompt = projectComposerContextForProvider({
      text: formatComposerContextReference(record),
      records: [record],
    });
    expect(prompt).toContain(metadata.url);
    expect(prompt).toContain("src/checkout.ts");
    expect(composerContextSendBlockReason({ version: 1, records: [record] })).toBeNull();
    const large = pullRequestComposerContext(
      {
        ...metadata,
        title: "x".repeat(3000),
        headBranch: "y".repeat(3000),
        baseBranch: "z".repeat(3000),
      },
      "pr-42",
      `src/${"[long file]".repeat(500)}.ts`,
    );
    expect(composerContextSendBlockReason({ version: 1, records: [large] })).toBeNull();
  });

  it.each(["existing-thread", "new-task"])("serializes %s sends for an older host", (path) => {
    const pr = pullRequestComposerContext(
      {
        number: 42,
        title: "Fix checkout",
        url: "https://github.com/example/repo/pull/42",
        headBranch: "fix-checkout",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      },
      "pr-42",
    );
    const review = {
      ...pr,
      contextId: ComposerContextId.make("review-1"),
      sectionId: "review",
      filePath: "checkout.ts",
      text: "Handle the empty cart",
      diff: "- old\n+ new",
    };
    const context: OrchestrationMessageContext = { version: 1, records: [terminal, review, pr] };
    const text = context.records.map(formatComposerContextReference).join(" ");
    const wire = serializeComposerMessageForServer(text, context, false);
    const message =
      path === "existing-thread"
        ? wire
        : buildProjectThreadStartTurnInput({
            ...wire,
            projectId: ProjectId.make("project"),
            projectCwd: "/workspace",
            threadId: "thread",
            commandId: "command",
            messageId: "message",
            createdAt: "2026-01-01T00:00:00Z",
            uploadedAttachments: [],
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceMode: "local",
            branch: null,
            worktreePath: null,
            startFromOrigin: false,
            worktreeBranchName: "unused",
          }).message;
    expect(message).not.toHaveProperty("context");
    expect(message.text).not.toContain("t2-context://");
    expect(
      upgradeLegacyContextMessage(message.text).records.find(
        (record) => record.kind === "terminal",
      ),
    ).toMatchObject({
      text: terminal.text,
      lineStart: terminal.lineStart,
      lineEnd: terminal.lineEnd,
    });
    expect(message.text).toContain(review.text);
    expect(message.text).toContain(review.diff);
    expect(message.text).toContain(pr.pullRequest!.url);
    expect(serializeComposerMessageForServer(text, context, true)).toEqual({ text, context });
    expect(context.records).toEqual([terminal, review, pr]);
  });
});

describe("threadComposerContext", () => {
  it("mints a schema-valid, stable id for agent-spawned thread ids", () => {
    const environmentId = EnvironmentId.make("env-1");
    const ref = {
      environmentId,
      threadId: ThreadId.make(`thread:mcp:${encodeURIComponent("3f2b:delegate")}:review:0`),
    };
    const contextId = threadComposerContext(ref, "Review").contextId;

    expect(() => ComposerContextId.make(contextId)).not.toThrow();
    expect(threadComposerContext(ref, "Renamed").contextId).toBe(contextId);
    expect(
      threadComposerContext({ environmentId, threadId: ThreadId.make("abc-123") }, "t").contextId,
    ).toBe("thread_abc-123");
  });

  it("mints a schema-valid, stable id for agent-spawned thread ids", () => {
    const environmentId = EnvironmentId.make("env-1");
    const ref = {
      environmentId,
      threadId: ThreadId.make(`thread:mcp:${encodeURIComponent("3f2b:delegate")}:review:0`),
    };
    const contextId = threadComposerContext(ref, "Review").contextId;

    expect(() => ComposerContextId.make(contextId)).not.toThrow();
    expect(threadComposerContext(ref, "Renamed").contextId).toBe(contextId);
    expect(
      threadComposerContext({ environmentId, threadId: ThreadId.make("abc-123") }, "t").contextId,
    ).toBe("thread_abc-123");
  });

});
