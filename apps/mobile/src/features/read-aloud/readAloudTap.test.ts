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

it("uses the tapped block offset for identical list-item text", () => {
  const markdown = "- Repeat\n- Repeat\n\n  | Header |\n  | --- |\n  | Cell |";
  const text = "Repeat\nRepeat\nHeader\nCell";
  const shown = {
    text,
    blocks: [
      { start: 0, end: 6, kind: "text" as const },
      { start: 7, end: 13, kind: "text" as const },
      { start: 14, end: text.length, kind: "table" as const },
    ],
  };
  expect(readAloudTapSource(markdown, shown, { text: "Repeat", index: 1, blockStart: 7 })).toEqual({
    from: markdown.lastIndexOf("Repeat"),
    word: true,
  });
  expect(readAloudTapSource(markdown, shown, { text: "Repeat", index: 1, blockStart: -1 })).toEqual(
    {
      from: markdown.indexOf("Repeat"),
      word: true,
    },
  );
  expect(
    readAloudTapSource(markdown, shown, { text: "Repeat", index: 1, blockStart: 14 }),
  ).toBeNull();
  expect(
    readAloudTapSource(markdown, shown, { text: "Repeat", index: 6, blockStart: 7 }),
  ).toBeNull();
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

it("maps icon-bearing text within the exact repeated block", () => {
  for (const prefix of ["", "Intro "]) {
    const line = `${prefix}[GitHub](https://github.com) hello`;
    const markdown = `- ${line}\n- ${line}`;
    const block = `${prefix}\uFFFC\u2060GitHub hello`;
    const text = `${block}\n${block}`;
    const start = block.length + 1;
    const shown = {
      text,
      blocks: [
        { start: 0, end: block.length, kind: "text" as const },
        { start, end: text.length, kind: "text" as const },
      ],
    };
    const tapText = `${prefix}GitHub hello`;
    expect(
      readAloudTapSource(markdown, shown, {
        text: tapText,
        index: tapText.indexOf("hello"),
        blockStart: start,
      }),
    ).toEqual({ from: markdown.lastIndexOf("hello"), word: true });
  }
  const snapshot = "\uFFFC\u2060GitHub hello";
  const shown = {
    text: snapshot,
    blocks: [{ start: 0, end: snapshot.length, kind: "text" as const }],
  };
  expect(
    readAloudTapSource("[GitHub](https://github.com) hello", shown, {
      text: "GitHub stale",
      index: 0,
      blockStart: 0,
    }),
  ).toBeNull();
  const image = "\uFFFC\u2060 hello";
  expect(
    readAloudTapSource(
      image,
      { text: image, blocks: [{ start: 0, end: image.length, kind: "text" as const }] },
      { text: image, index: 3, blockStart: 0 },
    ),
  ).toEqual({ from: 3, word: true });
});

it("keeps a repeated selection in its identified block", () => {
  const markdown = "- Repeat\n- Repeat\n\n  | Key |\n  | --- |\n  | Value |";
  const shown = {
    text: "Repeat\nRepeat\nKey\nValue",
    blocks: [
      { start: 0, end: 6, kind: "text" as const },
      { start: 7, end: 13, kind: "text" as const },
      { start: 14, end: 23, kind: "table" as const },
    ],
  };
  expect(
    readAloudSelectionSource(markdown, shown, { text: "Repeat", start: 0, blockStart: 7 }),
  ).toBe(11);
  expect(
    readAloudSelectionSource(markdown, shown, { text: "Repeat", start: 0, blockStart: 14 }),
  ).toBeNull();
  expect(
    readAloudSelectionSource(markdown, shown, { text: "Repeat", start: 0, blockStart: -1 }),
  ).toBe(2);
});

it("matches icon-stripped selections using their raw native start", () => {
  const markdown =
    "Intro.\n\n[GitHub](https://github.com) hello and [docs](https://example.com) finish";
  const prefix = "Intro.\n";
  const snapshot = `${prefix}\uFFFC\u2060GitHub hello and \uFFFC\u2060docs finish`;
  const shown = {
    text: snapshot,
    blocks: [{ start: 0, end: snapshot.length, kind: "text" as const }],
  };
  expect(
    readAloudSelectionSource(markdown, shown, {
      text: "GitHub hello and docs finish",
      start: prefix.length,
      blockStart: 0,
    }),
  ).toBe(markdown.indexOf("GitHub"));
  for (const start of [prefix.length + 1, prefix.length + 2]) {
    expect(
      readAloudSelectionSource(markdown, shown, {
        text: "GitHub hello and docs finish",
        start,
        blockStart: 0,
      }),
    ).toBe(markdown.indexOf("GitHub"));
  }
  expect(
    readAloudSelectionSource(markdown, shown, {
      text: "hello",
      start: snapshot.indexOf("hello"),
      blockStart: 0,
    }),
  ).toBe(markdown.indexOf("hello"));
  expect(
    readAloudSelectionSource(markdown, shown, {
      text: "GitHub stale",
      start: prefix.length,
      blockStart: 0,
    }),
  ).toBeNull();
  expect(
    readAloudSelectionSource(markdown, shown, {
      text: "GitHub hello and docs finish extra",
      start: prefix.length,
      blockStart: 0,
    }),
  ).toBeNull();
});

it("keeps repeated icon-bearing selections in their exact block", () => {
  const line = "[GitHub](https://github.com) hello";
  const markdown = `- ${line}\n- ${line}`;
  const block = "\uFFFC\u2060GitHub hello";
  const text = `${block}\n${block}`;
  const start = block.length + 1;
  const shown = {
    text,
    blocks: [
      { start: 0, end: block.length, kind: "text" as const },
      { start, end: text.length, kind: "text" as const },
    ],
  };
  expect(
    readAloudSelectionSource(markdown, shown, {
      text: "GitHub hello",
      start: 0,
      blockStart: start,
    }),
  ).toBe(markdown.lastIndexOf("GitHub"));
  const image = "\uFFFC\u2060 hello";
  expect(
    readAloudSelectionSource(
      image,
      { text: image, blocks: [{ start: 0, end: image.length, kind: "text" as const }] },
      { text: image, start: 0, blockStart: 0 },
    ),
  ).toBe(3);
});

it("maps selection from the validated start after an omitted link icon", () => {
  const markdown = "Previous[ next](https://example.com)";
  const text = "Previous\uFFFC\u2060 next";
  const shown = { text, blocks: [{ start: 0, end: text.length, kind: "text" as const }] };
  for (const start of [text.indexOf("\uFFFC"), text.indexOf("\u2060")])
    expect(readAloudSelectionSource(markdown, shown, { text: " next", start, blockStart: 0 })).toBe(
      markdown.indexOf("next"),
    );
});
