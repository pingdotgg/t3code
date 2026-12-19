import { assert, it } from "@effect/vitest";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  ComposerContextId,
  EnvironmentId,
  type ImageContextRecord,
  type PreviewAnnotationContextRecord,
  type TerminalContextRecord,
  type ThreadContextRecord,
  ThreadId,
} from "@t3tools/contracts";
import { encodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import {
  collectComposerContextReferences,
  environmentContextRecord,
  formatComposerContextReference,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import { copiedContextFragment, importPastedContext, planComposerPaste } from "./contextPaste.ts";

const here = EnvironmentId.make("local");
const elsewhere = EnvironmentId.make("laptop");

const image: ImageContextRecord = {
  version: 1,
  kind: "image",
  contextId: ComposerContextId.make("image_att-1"),
  label: "shot.png",
  attachmentId: "att-1",
  name: "shot.png",
  mimeType: "image/png",
  sizeBytes: 4,
};

const terminal: TerminalContextRecord = {
  version: 1,
  kind: "terminal",
  contextId: ComposerContextId.make("terminal_t-1"),
  label: "Terminal 1 line 3",
  terminalId: "term-1",
  terminalLabel: "Terminal 1",
  lineStart: 3,
  lineEnd: 3,
  text: "npm ERR!",
};

const thread = (environmentId: EnvironmentId, id: string): ThreadContextRecord => ({
  version: 1,
  kind: "thread",
  contextId: toKindScopedComposerContextId("thread", id),
  label: `Thread ${id}`,
  environmentId,
  threadId: ThreadId.make(id),
  title: `Thread ${id}`,
});

const clipboard = (formats: Record<string, string>) => ({
  getData: (format: string) => formats[format] ?? "",
});

const copied = (text: string, records: ReadonlyArray<ImageContextRecord | TerminalContextRecord>) =>
  clipboard({
    "text/plain": text,
    [COMPOSER_CONTEXT_CLIPBOARD_MIME]:
      encodeComposerContextFragment({
        version: 1,
        source: { environmentId: elsewhere },
        records: [...records],
      }) ?? "",
  });

it("a copied message's pictures come as records, so the clipboard's image files are not attached again", () => {
  const text = `See ${formatComposerContextReference(image)} and ${formatComposerContextReference(terminal)}`;
  const plan = planComposerPaste({
    data: copied(text, [image, terminal]),
    files: [new File([new Uint8Array([1, 2, 3, 4])], "shot.png", { type: "image/png" })],
    asText: false,
    plainTextOnly: false,
  });
  assert.isFalse(plan.attachFiles);
  assert.deepStrictEqual(plan.besideText, []);
  assert.strictEqual(plan.paste.text, text);
  assert.deepStrictEqual(
    plan.paste.context?.records.map((record) => record.contextId),
    [image.contextId, terminal.contextId],
  );
  assert.strictEqual(plan.paste.context?.source.environmentId, elsewhere);
});

it("only the records the pasted text names come along, and paste-as-text brings none", () => {
  const text = `Only ${formatComposerContextReference(terminal)}`;
  const data = copied(text, [image, terminal]);
  const plan = planComposerPaste({ data, files: [], asText: false, plainTextOnly: false });
  assert.deepStrictEqual(
    plan.paste.context?.records.map((record) => record.contextId),
    [terminal.contextId],
  );
  assert.isNull(
    planComposerPaste({ data, files: [], asText: true, plainTextOnly: true }).paste.context,
  );
});

it("pasted records join the draft under chips of their own, and their files are read again", () => {
  const text = `See ${formatComposerContextReference(image)} and ${formatComposerContextReference(terminal)}`;
  const { paste } = planComposerPaste({
    data: copied(text, [image, terminal]),
    files: [],
    asText: false,
    plainTextOnly: false,
  });
  const imported = importPastedContext({
    paste,
    environmentId: here,
    linked: new Set(),
    existing: new Map(),
    ids: ["fresh-1", "fresh-2"],
  });
  const chip = toKindScopedComposerContextId("image", "fresh-1");
  assert.deepStrictEqual(imported.attachments, [
    { record: image, contextId: chip, annotation: null },
  ]);
  assert.deepStrictEqual(imported.annotations, [terminal]);
  assert.deepStrictEqual(
    collectComposerContextReferences(imported.text).map((reference) => reference.contextId),
    [chip, terminal.contextId],
  );
});

it("a pasted machine mention keeps its chip and record, as apps/web", () => {
  const machine = environmentContextRecord(elsewhere, "Laptop");
  const imported = importPastedContext({
    paste: {
      text: `run on ${formatComposerContextReference(machine)}`,
      context: { version: 1, source: { environmentId: here }, records: [machine] },
    },
    environmentId: here,
    linked: new Set(),
    existing: new Map(),
    ids: ["fresh-1"],
  });
  assert.deepStrictEqual(imported.annotations, [machine]);
  assert.strictEqual(imported.text, `run on ${formatComposerContextReference(machine)}`);
});

it("a pasted older annotation keeps the regions and drawings only its summary counts, capped, as apps/web (#53725)", () => {
  const annotation = (
    targetSummary: string,
    strokeCount?: number,
  ): PreviewAnnotationContextRecord => ({
    version: 1,
    kind: "preview-annotation",
    contextId: toKindScopedComposerContextId("preview-annotation", "ann-1"),
    label: "Preview annotation",
    annotationId: "ann-1",
    pageUrl: "http://localhost:3000/",
    pageTitle: "Home",
    comment: "Fix this",
    targetSummary,
    styleChanges: [],
    ...(strokeCount === undefined ? {} : { strokeCount }),
  });
  const pasted = (record: PreviewAnnotationContextRecord) => {
    const [imported] = importPastedContext({
      paste: {
        text: formatComposerContextReference(record),
        context: { version: 1, source: { environmentId: here }, records: [record] },
      },
      environmentId: here,
      linked: new Set(),
      existing: new Map(),
      ids: ["fresh-1"],
    }).annotations;
    return imported?.kind === "preview-annotation"
      ? [imported.regionCount, imported.strokeCount]
      : null;
  };
  assert.deepStrictEqual(pasted(annotation("2 marked regions, 3 drawings.")), [2, 3]);
  assert.deepStrictEqual(
    pasted(annotation(`${"9".repeat(400)} marked regions`, 2 ** 31)),
    [500, 500],
  );
});

it("a record the draft already holds keeps its chip; a different one by the same id gets a fresh one", () => {
  const same = importPastedContext({
    paste: {
      text: formatComposerContextReference(terminal),
      context: { version: 1, source: { environmentId: here }, records: [terminal] },
    },
    environmentId: here,
    linked: new Set(),
    existing: new Map([[terminal.contextId, terminal]]),
    ids: ["fresh-1"],
  });
  assert.deepStrictEqual(same.annotations, []);
  assert.strictEqual(same.text, formatComposerContextReference(terminal));

  const other = { ...terminal, text: "something else" };
  const colliding = importPastedContext({
    paste: {
      text: formatComposerContextReference(other),
      context: { version: 1, source: { environmentId: here }, records: [other] },
    },
    environmentId: here,
    linked: new Set(),
    existing: new Map([[terminal.contextId, terminal]]),
    ids: ["fresh-1"],
  });
  assert.strictEqual(
    colliding.annotations[0]?.contextId,
    toKindScopedComposerContextId("terminal", "fresh-1"),
  );
});

it("copying chips from the draft carries the records they name, which a paste brings back", () => {
  const text = `Look ${formatComposerContextReference(terminal)}`;
  const fragment = copiedContextFragment(text, {
    environmentId: here,
    threadId: ThreadId.make("thread-1"),
    records: [image, terminal],
  });
  assert.isNotNull(fragment);
  const { paste } = planComposerPaste({
    data: clipboard({ "text/plain": text, [COMPOSER_CONTEXT_CLIPBOARD_MIME]: fragment ?? "" }),
    files: [],
    asText: false,
    plainTextOnly: false,
  });
  assert.deepStrictEqual(paste.context, {
    version: 1,
    source: { environmentId: here, threadId: ThreadId.make("thread-1") },
    records: [terminal],
  });
  assert.isNull(
    copiedContextFragment("plain words", { environmentId: here, threadId: null, records: [image] }),
  );
});

it("threads on this machine or a linked one become mentions; any other machine's are left out", () => {
  const own = thread(here, "own");
  const linked = thread(elsewhere, "linked");
  const foreign = thread(EnvironmentId.make("stranger"), "foreign");
  const imported = importPastedContext({
    paste: {
      text: [own, linked, foreign].map(formatComposerContextReference).join(" "),
      context: { version: 1, source: { environmentId: here }, records: [own, linked, foreign] },
    },
    environmentId: here,
    linked: new Set([elsewhere]),
    existing: new Map(),
    ids: [],
  });
  assert.deepStrictEqual(imported.threadMentions, [
    { threadId: own.threadId, title: own.title },
    { threadId: linked.threadId, title: linked.title, environmentId: elsewhere },
  ]);
});
