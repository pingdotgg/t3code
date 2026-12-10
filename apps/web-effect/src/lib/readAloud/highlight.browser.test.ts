import { createReadAloudController } from "@t3tools/client-runtime/read-aloud";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts";
import { readAloudText } from "@t3tools/shared/read-aloud";
import { expect, it } from "vite-plus/test";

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
