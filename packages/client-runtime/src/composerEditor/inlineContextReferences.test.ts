import { ComposerContextId, type FileContextRecord } from "@t3tools/contracts/composerContext";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import {
  mapCapturedTextRange,
  recordingStartInsertion,
  settleDraftFileReferences,
  withoutInlineFileReferences,
} from "./inlineContextReferences.ts";

const recording = (id: string): FileContextRecord => ({
  version: 1,
  kind: "file",
  contextId: ComposerContextId.make(`file_${id}`),
  label: "Voice",
  attachmentId: id,
  name: "recording-1700000000000.wav",
  mimeType: "audio/wav",
  sizeBytes: 32_044,
});
const mention = threadContextRecord(
  { environmentId: EnvironmentId.make("environment"), threadId: ThreadId.make("thread") },
  "Mentioned",
);

it("drops a draft file's chip when the file is gone or the message is full", () => {
  const first = recording("first");
  const second = recording("second");
  const chip = formatComposerContextReference;
  const text = `${chip(first)} intro ${chip(mention)} ${chip(second)} outro`;
  const records = [first, mention, second];
  const attached = [{ id: "first" }, { id: "second" }];

  const kept = settleDraftFileReferences(text, records, attached, 3);
  expect(kept.text).toBe(text);
  expect(kept.records).toBe(records);

  // The first recording left the draft, e.g. with a relaunch.
  expect(settleDraftFileReferences(text, records, [{ id: "second" }], 3)).toEqual({
    text: `intro ${chip(mention)} ${chip(second)} outro`,
    records: [mention, second],
  });

  // One record must go: the newest recording stays attached, without its chip.
  expect(settleDraftFileReferences(text, records, attached, 2)).toEqual({
    text: `${chip(first)} intro ${chip(mention)} outro`,
    records: [first, mention],
  });
});

it("keeps a recording at the caret it started from", () => {
  const started = recordingStartInsertion({
    text: "before after",
    selection: { start: 7, end: 7 },
  });
  // Typed at the caret while recording: the recording stays ahead of it.
  expect(mapCapturedTextRange(started, "before more after")).toEqual({ start: 7, end: 7 });
  // Typed ahead of the caret: the recording follows its place.
  expect(mapCapturedTextRange(started, "well before after")).toEqual({ start: 12, end: 12 });
  // A selection the recording started with is kept, not replaced.
  expect(
    recordingStartInsertion({ text: "please fix it", selection: { start: 7, end: 13 } }),
  ).toMatchObject({ start: 13, end: 13 });
});

it("titles a line without its recording chips, keeping other references", () => {
  const chip = formatComposerContextReference;
  expect(withoutInlineFileReferences(`${chip(recording("first"))} Fix login`)).toBe("Fix login");
  expect(withoutInlineFileReferences(chip(recording("first")))).toBe("");
  expect(withoutInlineFileReferences(`See ${chip(mention)}`)).toBe(`See ${chip(mention)}`);
});
