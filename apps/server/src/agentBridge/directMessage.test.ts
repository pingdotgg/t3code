import { ComposerContextId, type FileContextRecord } from "@t3tools/contracts/composerContext";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import { createAttachmentId } from "../attachmentStore.ts";
import { directMessage, selectMuseAttachments } from "./directMessage.ts";

const attachment = {
  type: "file" as const,
  id: createAttachmentId(ThreadId.make("test"), "txt")!,
  name: "example.txt",
  mimeType: "text/plain",
  sizeBytes: 54,
};
const record: FileContextRecord = {
  version: 1,
  kind: "file",
  contextId: ComposerContextId.make("file_example"),
  label: attachment.name,
  attachmentId: attachment.id,
  name: attachment.name,
  mimeType: attachment.mimeType,
  sizeBytes: 54,
};
const input = {
  text: "[example.txt](t3-context://v1/file/file_example) Read the code.",
  attachments: [attachment],
  context: { version: 1 as const, records: [record] },
};

it("projects an attached file as its name without sending the internal link", () => {
  assert.deepEqual(directMessage(input), {
    bridgeText: "example.txt Read the code.",
    hasComposerContext: false,
    bridgeAttachmentIds: [attachment.id],
  });
});
it("blocks a missing attachment, unbound link, duplicate record or terminal context", () => {
  assert.isTrue(directMessage({ ...input, attachments: [] }).hasComposerContext);
  assert.isTrue(
    directMessage({ ...input, context: { version: 1, records: [] } }).hasComposerContext,
  );
  assert.isTrue(
    directMessage({ ...input, context: { version: 1, records: [record, record] } })
      .hasComposerContext,
  );
  const result = directMessage({
    ...input,
    context: {
      version: 1,
      records: [
        record,
        {
          version: 1,
          contextId: ComposerContextId.make("ctx_t"),
          kind: "terminal",
          label: "Terminal",
          terminalId: "term",
          terminalLabel: "Terminal",
          lineStart: 1,
          lineEnd: 1,
          text: "private output",
        },
      ],
    },
  });
  assert.isTrue(result.hasComposerContext);
  assert.notInclude(result.bridgeText, "private output");
});

it("only selects unique files directly attached by the user for a Muse delegation", () => {
  const source = { createdBy: "user" as const, role: "user" as const, attachments: [attachment] };
  const names = [attachment.name];
  assert.deepEqual(selectMuseAttachments(source, names), [attachment]);
  assert.isUndefined(selectMuseAttachments(undefined, names));
  assert.isUndefined(selectMuseAttachments({ ...source, createdBy: "agent" }, names));
  assert.isUndefined(
    selectMuseAttachments({ ...source, senderThreadId: ThreadId.make("outside") }, names),
  );
  assert.isUndefined(
    selectMuseAttachments({ ...source, attachments: [attachment, attachment] }, names),
  );
  assert.isUndefined(selectMuseAttachments(source, [...names, ...names]));
  assert.isUndefined(selectMuseAttachments(source, ["missing.txt"]));
  assert.isUndefined(selectMuseAttachments(source, ["../example.txt"]));
});
