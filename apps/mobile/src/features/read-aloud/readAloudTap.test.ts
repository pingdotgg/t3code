import { expect, it } from "vite-plus/test";
import { readAloudSelectionSource, readAloudTapSource } from "./readAloudTap";

const markdown = "Intro **here**.\n\n> Quoted text.\n\nIntro here.";
const blocks = ["Intro here.\nQuoted text.", "Intro here."];
const text = blocks.join("\n");
const shown = {
  text,
  blocks: [
    { start: 0, end: blocks[0]!.length, kind: "text" as const },
    { start: blocks[0]!.length + 1, end: text.length, kind: "text" as const },
  ],
};

it("finds the markdown a tap on a rendered block or quote reads from", () => {
  // The same words in a later block keep their own place.
  expect(readAloudTapSource(markdown, shown, { text: "Intro here.", index: 6 })).toEqual({
    from: markdown.lastIndexOf("here"),
    word: true,
  });
  expect(readAloudTapSource(markdown, shown, { text: blocks[0]!, index: 1 })).toEqual({
    from: 0,
    word: true,
  });
  // A quote reports only its own text.
  expect(readAloudTapSource(markdown, shown, { text: "Quoted text.", index: 7 })).toEqual({
    from: markdown.indexOf("text."),
    word: true,
  });
  expect(readAloudTapSource(markdown, shown, { text: "Not shown", index: 0 })).toBeNull();
});

it("finds the markdown a selection reads from, in the block it was made in", () => {
  expect(readAloudSelectionSource(markdown, shown, { text: "here.", start: 6 })).toBe(
    markdown.indexOf("here"),
  );
  // The second block reports the same text at the same place, and its own block wins there.
  const second = { ...shown, blocks: [shown.blocks[1]!] };
  expect(readAloudSelectionSource(markdown, second, { text: "here.", start: 6 })).toBe(
    markdown.lastIndexOf("here"),
  );
  expect(readAloudSelectionSource(markdown, shown, { text: "", start: 0 })).toBeNull();
});

it("keeps a tap and a selection in their own block after a bare path shown as a chip", () => {
  const reply = "See /home/me/app.ts\n\n~~~\necho hello\n~~~\n\nNow proceed here.";
  // The chip is an attachment, and the code block a block of its own.
  const parts = ["See \uFFFC", "echo hello", "Now proceed here."];
  let start = 0;
  const rendered = {
    text: parts.join("\n"),
    blocks: parts.map((part, index) => {
      const block = { start, end: start + part.length, kind: index === 1 ? "code" : "text" };
      start = block.end + 1;
      return block as { start: number; end: number; kind: "text" };
    }),
  };
  expect(readAloudSelectionSource(reply, rendered, { text: "proceed", start: 4 })).toBe(
    reply.indexOf("proceed"),
  );
  expect(readAloudTapSource(reply, rendered, { text: "Now proceed here.", index: 4 })).toEqual({
    from: reply.indexOf("proceed"),
    word: true,
  });
  // A reply that opens with the chip has a block of nothing but the attachment.
  const alone = {
    ...rendered,
    text: rendered.text.slice(4),
    blocks: rendered.blocks.map((block) => ({
      ...block,
      start: Math.max(block.start - 4, 0),
      end: block.end - 4,
    })),
  };
  expect(
    readAloudTapSource(reply.slice(4), alone, { text: "Now proceed here.", index: 4 }),
  ).toEqual({ from: reply.slice(4).indexOf("proceed"), word: true });
});
