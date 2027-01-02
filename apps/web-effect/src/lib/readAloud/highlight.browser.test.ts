import { createReadAloudController } from "@t3tools/client-runtime/read-aloud";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import { readAloudText } from "@t3tools/shared/read-aloud";
import { expect, it } from "vite-plus/test";

import { renderWordsHtml } from "../wordsMarkdown.ts";
import { createReadAloudHighlight } from "./highlight.ts";

const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };

/** A controller whose playback reports the words a test names. */
const wordsController = () => {
  const words = { emit: (_word: { start: number; end: number } | null) => {} };
  const controller = createReadAloudController(async () => {
    const finished = Promise.withResolvers<void>();
    return {
      play: async () => {},
      pause: () => {},
      stop: () => finished.resolve(),
      finished: finished.promise,
      words: (listener) => {
        words.emit = listener;
        return () => {
          words.emit = () => {};
        };
      },
    };
  });
  return { controller, words };
};

const mountReply = (html: string) => {
  const element = document.createElement("div");
  element.innerHTML = html;
  document.body.append(element);
  return element;
};

const painted = (name: string) => [...(CSS.highlights.get(name) ?? [])].map(String);

it("read-aloud highlight styles apply only while a reply is read, as apps/web (#50489)", async () => {
  const controller = createReadAloudController(() => new Promise(() => {}));
  const highlight = createReadAloudHighlight(controller);
  const element = document.createElement("div");
  element.textContent = "A reply to read.";
  document.body.append(element);
  const unregister = highlight.root("reply", element);
  const marked = () => document.documentElement.hasAttribute("data-read-aloud-highlights");

  expect(marked()).toBe(false);
  void controller.start("reply", "A reply to read.", settings);
  await expect.poll(marked).toBe(true);
  controller.stop();
  expect(marked()).toBe(false);

  unregister();
  element.remove();
});

it("highlights the paragraph being read when paragraphs share their first and last words, as apps/web (#50634)", async () => {
  const { controller, words } = wordsController();
  const highlight = createReadAloudHighlight(controller);
  const markdown = "Status amber complete.\n\nStatus cedar complete.";
  const element = mountReply("<p>Status amber complete.</p><p>Status cedar complete.</p>");
  const unregister = highlight.root("reply", element);
  void controller.start("reply", markdown, settings);
  await expect.poll(() => controller.getSnapshot().status).toBe("playing");
  const spoken = readAloudText(markdown, true);
  for (const word of ["amber", "cedar"]) {
    const start = spoken.indexOf(word);
    words.emit({ start, end: start + word.length });
    expect(painted("t3-read-aloud-block")).toEqual([`Status ${word} complete.`]);
    expect(painted("t3-read-aloud-word")).toEqual([word]);
  }
  controller.stop();
  unregister();
  element.remove();
});

it("tints a mark set apart after the block's last word, as apps/web (#51011)", async () => {
  const { controller, words } = wordsController();
  const highlight = createReadAloudHighlight(controller);
  const markdown = "On y va ?\n\nPrêt ?";
  const element = mountReply("<p>On y va ?</p><p>Prêt ?</p>");
  const unregister = highlight.root("reply", element);
  void controller.start("reply", markdown, settings);
  await expect.poll(() => controller.getSnapshot().status).toBe("playing");
  const spoken = readAloudText(markdown, true);
  const start = spoken.indexOf("Prêt");
  words.emit({ start, end: start + 4 });
  expect(painted("t3-read-aloud-block")).toEqual(["Prêt ?"]);
  expect(painted("t3-read-aloud-word")).toEqual(["Prêt"]);
  controller.stop();
  unregister();
  element.remove();
});

it("highlights each paragraph of a loose list item and a quote under a tight one on their own, and follows a block lit whole, as apps/web (#53089, #53164, #52531)", async () => {
  const { controller, words } = wordsController();
  const highlight = createReadAloudHighlight(controller);
  const markdown =
    "Then:\n\n1. The server starts.\n\n   The server stops.\n\n- Check the logs.\n  > Check the docs.";
  const element = mountReply(renderWordsHtml(markdown));
  const unregister = highlight.root("reply", element);
  void controller.start("reply", markdown, settings);
  await expect.poll(() => controller.getSnapshot().status).toBe("playing");
  const spoken = readAloudText(markdown, true);
  const read = (word: string) => {
    const start = spoken.indexOf(word);
    words.emit({ start, end: start + word.length });
  };
  read("The server stops");
  expect(painted("t3-read-aloud-block")).toEqual(["The server stops."]);
  expect([...(CSS.highlights.get("t3-read-aloud-word") ?? [])][0]?.startContainer.textContent).toBe(
    "The server stops.",
  );
  read("Check the logs");
  expect(painted("t3-read-aloud-block")).toEqual(["Check the logs."]);
  read("Check the docs");
  expect(painted("t3-read-aloud-block")).toEqual(["Check the docs."]);
  controller.stop();
  unregister();
  element.remove();
});

it("keeps a tight list item's highlight off its sublist and finds a quote's words in an item that opens with one, as apps/web (#53489)", async () => {
  const { controller, words } = wordsController();
  const highlight = createReadAloudHighlight(controller);
  const markdown =
    "Sources:\n\n- See https://github.com/pingdotgg/t3code\n  - Nested child one\n  - More on GitHub\n- > Quoted alpha words.";
  const element = mountReply(renderWordsHtml(markdown));
  const unregister = highlight.root("reply", element);
  void controller.start("reply", markdown, settings);
  await expect.poll(() => controller.getSnapshot().status).toBe("playing");
  const spoken = readAloudText(markdown, true);
  // A link spoken by name shows no "on" or "GitHub"; the sublist under it must not take them.
  const on = spoken.indexOf("on GitHub");
  words.emit({ start: on, end: on + 2 });
  expect(painted("t3-read-aloud-block").map((block) => block.trim())).toEqual([
    "See https://github.com/pingdotgg/t3code",
  ]);
  expect(painted("t3-read-aloud-word")).toEqual([]);
  // An item that starts with a quote shows no words of its own; the quote's are found.
  const alpha = spoken.indexOf("alpha");
  words.emit({ start: alpha, end: alpha + 5 });
  expect(painted("t3-read-aloud-block")).toEqual(["Quoted alpha words."]);
  expect(painted("t3-read-aloud-word")).toEqual(["alpha"]);
  controller.stop();
  unregister();
  element.remove();
});

it("skips footnote marks, back links and the hidden Footnotes heading, as apps/web (#53182, #53303)", async () => {
  const { controller, words } = wordsController();
  const highlight = createReadAloudHighlight(controller);
  const markdown =
    "This is cited[^1]\n\nSeen[^1] in 1 place, per the docs[^2] and guide[^2].\n\n[^1]: Spec.\n\n[^2]: https://Example.COM/docs explains details.";
  const element = mountReply(renderWordsHtml(markdown));
  const unregister = highlight.root("reply", element);
  void controller.start("reply", markdown, settings);
  await expect.poll(() => controller.getSnapshot().status).toBe("playing");
  const spoken = readAloudText(markdown, true);
  const paintedWord = (word: string, at = spoken.indexOf(word)) => {
    words.emit({ start: at, end: at + word.length });
    return [...(CSS.highlights.get("t3-read-aloud-word") ?? [])].map(
      (range) =>
        `${range.startContainer.parentElement?.closest("sup") ? "mark " : ""}${String(range)}`,
    );
  };
  expect(paintedWord("This")).toEqual(["This"]);
  // The mark is not said, so the spoken "1" is the reply's own.
  expect(paintedWord("1", spoken.indexOf(" 1 ") + 1)).toEqual(["1"]);
  expect(paintedWord("explains")).toEqual(["explains"]);
  const spec = [...element.querySelectorAll("p")].find((p) =>
    p.textContent?.startsWith("Spec."),
  )?.firstChild;
  expect(spec && highlight.sourceAt("reply", markdown, spec, 0)).toBe(markdown.indexOf("Spec."));
  controller.stop();
  unregister();
  element.remove();
});

it("reads a list item from the clicked word, not the item's start, as apps/web (#51762)", () => {
  const { controller } = wordsController();
  const highlight = createReadAloudHighlight(controller);
  const markdown = "- First item\n- Second item";
  const second = markdown.indexOf("Second");
  const element = mountReply(
    `<ul><li data-speech-start="0" data-speech-end="12">First item</li>` +
      `<li data-speech-start="${second - 2}" data-speech-end="${markdown.length}">Second item</li></ul>`,
  );
  const unregister = highlight.root("reply", element);
  const item = element.querySelectorAll("li")[1]?.firstChild;
  expect(item && highlight.sourceAt("reply", markdown, item, 7)).toBe(markdown.lastIndexOf("item"));
  unregister();
  element.remove();
});

it("highlights words on either side of a raw <br> tag, as apps/web (#60720)", async () => {
  const { controller, words } = wordsController();
  const highlight = createReadAloudHighlight(controller);
  const markdown = "| Step | Result |\n| --- | --- |\n| Run tests<br>Fix lint | Done |";
  const element = mountReply(
    "<table><thead><tr><th>Step</th><th>Result</th></tr></thead>" +
      "<tbody><tr><td>Run tests<br>Fix lint</td><td>Done</td></tr></tbody></table>",
  );
  const unregister = highlight.root("reply", element);
  void controller.start("reply", markdown, settings);
  await expect.poll(() => controller.getSnapshot().status).toBe("playing");
  const spoken = readAloudText(markdown, true);
  const start = spoken.indexOf("Fix");
  expect(start).toBeGreaterThan(-1);
  words.emit({ start, end: start + 3 });
  expect(painted("t3-read-aloud-word")).toEqual(["Fix"]);
  const fix = [...element.querySelectorAll("td")[0]!.childNodes].find((node) =>
    node.textContent?.includes("Fix"),
  );
  expect(fix && highlight.sourceAt("reply", markdown, fix, 0)).toBe(markdown.indexOf("Fix"));
  controller.stop();
  unregister();
  element.remove();
});

it("highlights an inline-code path inside a link label as written, as apps/web (#62010)", async () => {
  const { controller, words } = wordsController();
  const highlight = createReadAloudHighlight(controller);
  const markdown = "See [`/tmp/a.ts`](https://example.com) then `/tmp/a.ts`";
  const element = mountReply(
    '<p>See <a href="https://example.com"><code>/tmp/a.ts</code></a> then <code>/tmp/a.ts</code></p>',
  );
  const unregister = highlight.root("reply", element);
  void controller.start("reply", markdown, settings);
  await expect.poll(() => controller.getSnapshot().status).toBe("playing");
  const spoken = readAloudText(markdown, true);
  expect(spoken).toBe("See /tmp/a.ts then a.ts.");
  const pathAt = spoken.indexOf("/tmp/a.ts");
  words.emit({ start: pathAt, end: pathAt + "/tmp/a.ts".length });
  expect(painted("t3-read-aloud-word")).toEqual(["/tmp/a.ts"]);
  const fileAt = spoken.lastIndexOf("a.ts");
  words.emit({ start: fileAt, end: fileAt + "a.ts".length });
  expect(painted("t3-read-aloud-word")).toEqual(["a.ts"]);
  controller.stop();
  unregister();
  element.remove();
});

it("paints the reply being read in the window showing it, as a popped-out thread's, as apps/web (#66197)", async () => {
  const { controller } = wordsController();
  const highlight = createReadAloudHighlight(controller);
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const popout = frame.contentDocument!.defaultView!;
  const element = popout.document.createElement("div");
  element.textContent = "A reply to read.";
  popout.document.body.append(element);
  const unregister = highlight.root("reply", element);
  const playing = new Promise<void>((resolve) => {
    const unsubscribe = controller.subscribe(() => {
      if (controller.getSnapshot().status !== "playing") return;
      unsubscribe();
      resolve();
    });
  });
  void controller.start("reply", "A reply to read.", settings);
  await playing;
  expect(popout.CSS.highlights.has("t3-read-aloud-block")).toBe(true);
  controller.stop();
  expect(popout.CSS.highlights.has("t3-read-aloud-block")).toBe(false);
  unregister();
  frame.remove();
});
