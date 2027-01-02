import "~/index.css";

import {
  EnvironmentId,
  MessageId,
  ThreadGroupId,
  ThreadGroupName,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { expect, it } from "vite-plus/test";

import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { environmentContextRecord } from "@t3tools/shared/composerContextReferences";
import {
  environmentContextReference,
  threadGroupContextRecord,
  threadGroupContextReference,
} from "~/lib/composerContextRecords";
import { composerContextRecordsFromDraft } from "../composerContextPresentation";
import { render } from "../../../test/render";
import { CollapsedComposerPromptPreview } from "./CollapsedComposerPromptPreview";

function quote(text: string, comment?: string): string {
  return serializeAssistantCitation({
    version: 1,
    environmentId: EnvironmentId.make("environment:test"),
    threadId: ThreadId.make("thread:test"),
    messageId: MessageId.make("message:assistant"),
    text,
    start: 0,
    end: text.length,
    prefix: "",
    suffix: "",
    ...(comment === undefined ? {} : { comment }),
  });
}

it("shows quotes, file mentions, context references and skills as chips", async () => {
  const buildHost = environmentContextRecord(EnvironmentId.make("environment:build"), "Build host");
  const backendGroup = threadGroupContextRecord(
    EnvironmentId.make("environment:build"),
    { id: ThreadGroupId.make("group-backend"), name: ThreadGroupName.make("Backend") },
    "Platform / Backend",
  );
  // No draft record backs this one, so the editor shows it as unresolved and so must the row.
  const terminal = formatInlineContextReference({
    kind: "terminal",
    contextId: "terminal_1",
    label: "Terminal 1",
  });
  const environment = formatInlineContextReference(environmentContextReference(buildHost));
  const threadGroup = formatInlineContextReference(threadGroupContextReference(backendGroup));
  const prompt = `${quote("Cache the parsed config.")} vs ${quote("Retry on 503.", "Also on 429?")} in [package.json](package.json) and [file.txt](C:\\dir\\file.txt) per ${terminal} on ${environment} for ${threadGroup} with $review-pr please`;

  await using screen = await render(
    <CollapsedComposerPromptPreview
      prompt={prompt}
      skills={[
        { name: "review-pr", displayName: "Review PR", path: "/skills/review-pr", enabled: true },
      ]}
      contextRecords={composerContextRecordsFromDraft({
        terminalContexts: [],
        threadGroupContexts: [backendGroup],
        environmentContexts: [buildHost],
      })}
      theme="light"
    />,
    // The inert preview has no router-dependent children.
    { router: false },
  );
  const { container } = screen;

  const chips = [...container.querySelectorAll('[data-slot="context-chip"]')];
  expect(chips.map((chip) => chip.textContent)).toEqual([
    "Cache the parsed config.",
    "Also on 429?",
    "package.json",
    "file.txt",
    "Terminal 1",
    "Build host",
    "Backend",
    "Review PR",
  ]);
  expect(
    chips
      .filter((chip) => chip.getAttribute("data-state") === "unresolved")
      .map((c) => c.textContent),
  ).toEqual(["Terminal 1"]);
  expect(chips.every((chip) => chip.querySelector("svg") !== null)).toBe(true);
  expect(container.textContent).toBe(
    "Cache the parsed config. vs Also on 429? in package.json and file.txt per Terminal 1 on Build host for Backend with Review PR please",
  );
  // The row is one tap target that expands the composer, so chips stay inert.
  expect(container.querySelector("button, a, [tabindex]")).toBeNull();
});
