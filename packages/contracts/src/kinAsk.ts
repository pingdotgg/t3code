import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { KinText, KinTrimmedText, PositiveInt } from "./baseSchemas.ts";
import { ChatAttachmentId } from "./chatAttachment.ts";

export const KIN_ASK_BLOCKS_VERSION = 1;

const fallback = KinText.check(Schema.isMaxLength(600));
const id = KinTrimmedText.check(Schema.isMaxLength(40));
const label = KinTrimmedText.check(Schema.isMaxLength(80));
const fieldValue = KinText.check(Schema.isMaxLength(200));
const longText = KinText.check(Schema.isMaxLength(2000));
const inputFields = { id, label, fallback };

const showBlocks = [
  Schema.Struct({
    type: Schema.Literal("text"),
    text: longText,
    heading: Schema.optionalKey(Schema.Literal(true)),
    fallback,
  }),
  Schema.Struct({
    type: Schema.Literal("figure"),
    name: KinTrimmedText.check(Schema.isMaxLength(60)),
    label,
    value: KinText.check(Schema.isMaxLength(80)),
    fallback,
  }),
  Schema.Struct({
    type: Schema.Literal("table"),
    rows: Schema.Array(
      Schema.Struct({ label, value: fieldValue, was: Schema.optionalKey(fieldValue) }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
    fallback,
  }),
  Schema.Struct({
    type: Schema.Literal("file"),
    attachmentId: ChatAttachmentId,
    name: KinTrimmedText.check(Schema.isMaxLength(200)),
    mimeType: KinTrimmedText.check(Schema.isMaxLength(100)),
    fallback,
  }),
] as const;

const askBlocks = [
  Schema.Struct({
    type: Schema.Literal("value"),
    ...inputFields,
    value: Schema.optionalKey(fieldValue),
    format: Schema.optionalKey(Schema.Literals(["text", "amount", "date", "email", "number"])),
  }),
  Schema.Struct({ type: Schema.Literal("words"), ...inputFields }),
  Schema.Struct({ type: Schema.Literal("attach"), ...inputFields }),
] as const;

const showTypes = new Set<string>(showBlocks.map((block) => block.fields.type.literal));
const knownTypes = new Set([...showTypes, ...askBlocks.map((block) => block.fields.type.literal)]);
const unknownBlock = Schema.Struct({
  type: id.check(
    Schema.makeFilter((type) => !knownTypes.has(type), { expected: "an unknown block type" }),
  ),
  fallback,
});

export const KinAskBlock = Schema.Union([...showBlocks, ...askBlocks, unknownBlock]);
export type KinAskBlock = typeof KinAskBlock.Type;

const registryAction = Schema.Struct({
  action: KinTrimmedText.check(
    Schema.isMaxLength(60),
    Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/),
  ),
});

export const KinAskButton = Schema.Struct({
  id,
  label,
  main: Schema.optionalKey(Schema.Literal(true)),
  does: Schema.Union([Schema.Literal("answer"), Schema.Literal("submit"), registryAction]),
  /** The host's facts line, drawn above the button. */
  line: Schema.optionalKey(fieldValue),
  /** The host marks actions that need the owner's or co-owner's own tap. */
  protected: Schema.optionalKey(Schema.Literal(true)),
});
export type KinAskButton = typeof KinAskButton.Type;

export const KinAskStatus = Schema.Struct({ text: fieldValue });
export type KinAskStatus = typeof KinAskStatus.Type;

export const KinAskBlocks = Schema.Struct({
  v: PositiveInt,
  show: Schema.Array(KinAskBlock).check(Schema.isMaxLength(12)),
  ask: Schema.Array(KinAskBlock).check(
    Schema.isMaxLength(4),
    Schema.makeFilter((blocks) => blocks.every((block) => !showTypes.has(block.type)), {
      expected: "input blocks or unknown blocks",
    }),
  ),
  buttons: Schema.Array(KinAskButton).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(5),
    Schema.makeFilter((buttons) => buttons.filter((button) => button.main).length <= 1, {
      expected: "at most one main button",
    }),
  ),
  status: Schema.optionalKey(KinAskStatus),
});
export type KinAskBlocks = typeof KinAskBlocks.Type;

export const KIN_ASK_SUBMIT_ACTION = "submit";

export const KinAskSubmit = Schema.Struct({
  button: id,
  values: Schema.optionalKey(Schema.Record(id, fieldValue)),
  words: Schema.optionalKey(longText),
  attachmentId: Schema.optionalKey(ChatAttachmentId),
});
export type KinAskSubmit = typeof KinAskSubmit.Type;

const decodeBlocks = Schema.decodeUnknownOption(KinAskBlocks);

export function decodeKinAskBlocks(input: unknown): KinAskBlocks | null {
  try {
    return Option.getOrNull(decodeBlocks(input));
  } catch {
    return null;
  }
}
