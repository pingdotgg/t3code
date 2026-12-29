import { assert, it } from "@effect/vitest";

import { gradeOpenUi } from "./openui-grading.ts";

const block = 'root = Card([Facts([Fact("Env", "staging")])], "Release")';
const fenced = (program: string) => `\`\`\`openui-lang\n${program}\n\`\`\``;
const passes = (checks: ReturnType<typeof gradeOpenUi>) => checks.every((check) => check.pass);
const answer = (text: string) => gradeOpenUi({ answer: "block" }, text, text);

it("passes one sentence and one clean block", () => {
  assert.isTrue(
    passes(answer(`Staging passed and production waits on approval.\n\n${fenced(block)}`)),
  );
});

it("fails an answer with no block, a second block, or prose before it that is not one sentence", () => {
  const sentence = "Staging passed.";
  for (const text of [
    "Staging passed and production waits on approval.",
    `${sentence}\n\n${fenced(block)}\n\n${fenced(block)}`,
    fenced(block),
    `${sentence} Production waits.\n\n${fenced(block)}`,
    `${sentence}\n\n- one\n- two\n\n${fenced(block)}`,
    `## Status\n\n${fenced(block)}`,
  ]) {
    assert.isFalse(passes(answer(text)), text);
  }
});

it("fails a block the client could not draw", () => {
  for (const program of [
    'root = Card([x])\nx = Iframe("https://evil.test")',
    'root = Card([Text("cut off',
    "root = Card([a])",
  ]) {
    assert.isFalse(passes(answer(`Here it is.\n\n${fenced(program)}`)), program);
  }
});

it("grades only a finished turn's last text for a block", () => {
  const text = `Done.\n\n${fenced(block)}`;
  assert.isFalse(passes(gradeOpenUi({ answer: "block" }, text, undefined)));
});

it("fails a plain answer that carries a block, and ignores other fences", () => {
  const plain = { answer: "plain" } as const;
  assert.isTrue(passes(gradeOpenUi(plain, "Vite uses port 5173.", "Vite uses port 5173.")));
  assert.isTrue(passes(gradeOpenUi(plain, "```sh\nvite --port 5173\n```", undefined)));
  assert.isFalse(passes(gradeOpenUi(plain, `Port 5173.\n\n${fenced(block)}`, undefined)));
});

it("grades nothing when the case does not ask", () => {
  assert.deepEqual(gradeOpenUi(undefined, fenced(block), fenced(block)), []);
});
