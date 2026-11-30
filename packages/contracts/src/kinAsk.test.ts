import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { decodeKinAskBlocks, KinAskButton, KinAskSubmit } from "./kinAsk.ts";
import { KinChoiceCardState } from "./kinChat.ts";

const decodeCardState = Schema.decodeUnknownSync(KinChoiceCardState);
const decodeButton = Schema.decodeUnknownSync(KinAskButton);
const button = { id: "yes", label: "Ship it", main: true, does: "answer" } as const;
const blocks = { v: 1, show: [], ask: [], buttons: [button] };

it("keeps known block fields and falls back to the text of an unknown type", () => {
  const text = { type: "text", text: "Ready to ship.", heading: true, fallback: "Ready to ship." };
  const unknown = { type: "future_block", fallback: "A future block." };
  const value = {
    ...blocks,
    show: [text, { ...unknown, ignored: true }],
    ask: [{ ...unknown, ignored: true }],
  };
  expect(decodeKinAskBlocks(value)).toStrictEqual({
    ...blocks,
    show: [text, unknown],
    ask: [unknown],
  });
});

it("returns null for malformed blocks without rejecting the legacy card", () => {
  const card = {
    question: "Ship today?",
    detail: "The shipment is ready.",
    options: [
      { optionId: "yes", label: "Ship it", kind: "yes" },
      { optionId: "no", label: "Wait", kind: "no" },
    ],
    answer: null,
  };
  const text = { type: "text", text: "x".repeat(2001), fallback: "Ready to ship." };
  for (const malformed of [
    null,
    { ...blocks, show: [text] },
    { ...blocks, ask: [{ ...text, text: "Ready to ship." }] },
    { ...blocks, show: [{ type: "future_block" }] },
  ]) {
    expect(decodeKinAskBlocks(malformed)).toBeNull();
    expect(decodeCardState({ ...card, blocks: malformed })).toStrictEqual({
      ...card,
      blocks: malformed,
    });
  }
});

it("refuses two main buttons", () => {
  expect(
    decodeKinAskBlocks({ ...blocks, buttons: [button, { ...button, id: "no", label: "Wait" }] }),
  ).toBeNull();
});

it("accepts a registry name, not a URL, extra action payload, or free-form verb", () => {
  const decode = Schema.decodeUnknownOption(KinAskButton);
  const action = { ...button, does: { action: "money.record_receipt" } };
  expect(decode(action)).toMatchObject({ _tag: "Some", value: action });
  expect(decodeButton({ ...action, does: { ...action.does, url: "x" } })).toStrictEqual(action);
  for (const does of [
    { action: "", url: "x" },
    { action: "https://example.invalid/pay" },
    "money.record_receipt",
  ]) {
    expect(decode({ ...button, does })._tag).toBe("None");
  }
});

it("decodes submitted values only within the field bounds", () => {
  const decode = Schema.decodeUnknownOption(KinAskSubmit);
  const value = { button: "yes", values: { amount: "100.00" }, words: "Ready." };
  expect(decode(value)).toMatchObject({ _tag: "Some", value });
  for (const invalid of [
    { ...value, values: { ["x".repeat(41)]: "100.00" } },
    { ...value, values: { amount: "x".repeat(201) } },
    { ...value, words: "x".repeat(2001) },
  ]) {
    expect(decode(invalid)._tag).toBe("None");
  }
});
