import { expect, it } from "vite-plus/test";
import {
  readAloudPosition,
  readAloudShownText,
  readAloudSourceAtShown,
  readAloudTapAtShown,
  readAloudBlockFrom,
  readAloudSpeech,
  readAloudText,
  readAloudSentenceEnds,
  readAloudSentenceStart,
  splitReadAloudSpans,
  splitReadAloudText,
  spokenWordAt,
} from "./readAloud.ts";

it("reads visible prose and identifiers without link targets or fenced code", () => {
  const text =
    "# Findings\n\nUse **readAloud** and `message.id`. [Details](https://example.com/private).\n\n```ts\nsecret();\n```\n\nDone.";
  expect(readAloudText(text, true)).toBe(
    "Findings.\nUse readAloud and message.id. Details.\nDone.",
  );
  expect(readAloudText(text, false)).toContain("secret();");
  expect(readAloudText("![image](https://example.com/image)\n\n<!-- hidden -->", true)).toBe("");
  expect(readAloudText("Hello  \nworld.\n\n> First.\n>\n> Second.", true)).toBe(
    "Hello.\nworld.\nFirst.\nSecond.",
  );
  expect(readAloudText("> [!NOTE]\n> Check the logs.\n\n> [!TIP] Keep this.", true)).toBe(
    "Check the logs.\n[!TIP] Keep this.",
  );
  expect(readAloudText("> \\[!NOTE\\]\n> Check the logs.", true)).toBe("[!NOTE].\nCheck the logs.");
});

it("skips unreferenced footnotes without shifting the source of the following words", () => {
  const markdown = "Ship on Friday.\n\n[^old]: Ship on Monday.\n\nNotify the team.";
  const speech = readAloudSpeech(markdown, true);
  expect(speech.text).toBe("Ship on Friday.\nNotify the team.");
  expect(speech.sources[speech.text.indexOf("Notify")]).toBe(markdown.indexOf("Notify"));
});

it("reads only the first definition of each footnote reached from the reply", () => {
  const markdown = [
    "Ship on Friday[^date].",
    "[^old]: Old plan[^unused].",
    "[^unused]: Monday.",
    "[^DATE]: Confirmed[^time].",
    "[^date]: Superseded.",
    "    [^time]: Noon[^date].",
  ].join("\n\n");
  expect(readAloudText(markdown, false)).toBe("Ship on Friday.\nConfirmed.\nNoon.");
});

it("never reads diagram source, and reads formulas as the words it is given for them", () => {
  const diagram = "Flow:\n\n```mermaid\ngraph TD\n  A-->B\n```\n\nDone.";
  expect(readAloudText(diagram, false)).toBe("Flow:\nDone.");

  const markdown = "Area is $\\pi r^2$ here.\n\n$$\n\\frac{a}{b}\n$$\n\nCosts $5 or $10.";
  const words: Record<string, string> = { "\\pi r^2": "pi r squared", "\\frac{a}{b}": "a over b" };
  const speech = readAloudSpeech(markdown, true, { math: (tex) => words[tex] });
  expect(speech.text).toBe("Area is pi r squared here.\na over b.\nCosts $5 or $10.");
  // The words stand for the formula, so they map back into its source.
  const squared = speech.text.indexOf("squared");
  const formula = markdown.indexOf("$\\pi");
  expect(speech.sources[squared]).toBeGreaterThanOrEqual(formula);
  expect(speech.sources[squared]).toBeLessThan(markdown.indexOf(" here"));
  // Without a reader, formulas read as the TeX the reply shows.
  expect(readAloudText(markdown, true)).toContain("$\\pi r^2$");
});

it("reads file chips as they show, and bare addresses as a person would say them", () => {
  expect(
    readAloudText(
      "Open `apps/server/src/SpeechAligner.ts:120`, [`a.ts:4`](/repo/a.ts#L4), `b.ts:10-20`, and [the reader](src/reader.ts).",
      true,
    ),
  ).toBe("Open SpeechAligner.ts line 120, a.ts line 4, b.ts lines 10 to 20, and the reader.");
  expect(
    readAloudText(
      [
        "https://github.com/pingdotgg/t3code/pull/35910",
        "https://github.com/pingdotgg/t3code/commit/7ff4ccb5231f9e0a8d6c4b2e1f0a9b8c7d6e5f4a",
        "https://github.com/pingdotgg/t3code/blob/main/apps/web/src/index.css#L4",
        "https://github.com/o/docs/blob/main/Release%20Notes.md",
        "https://gitlab.com/o/r/-/blob/main/a%0Ab.md",
        "https://gitlab.com/group/sub/proj/-/merge_requests/7",
        "<https://t3.codes/docs>",
        "https://example.org/caf%C3%A9%20menu",
        "https://example.com/api/v2/users?filter=active",
        "[labeled](https://example.com/a/b/c)",
        "<http://[::1]:5173/settings>",
        "<https://example.com:/api/v2?token=secret>",
      ].join(", "),
      true,
    ),
  ).toBe(
    "t3code pull request 35910, t3code commit 7ff4ccb, index.css in t3code, Release Notes.md in docs, a b.md in r, proj merge request 7, t3.codes/docs, example.org/café menu, example.com, labeled, [::1]/settings, example.com.",
  );
  const reply = "下载 https://example.com/api/v2。不要安装旧版。";
  expect(readAloudText(reply, true)).toBe(
    readAloudText("下载 <https://example.com/api/v2>。不要安装旧版。", true),
  );
  expect(readAloudSourceAtShown(reply, reply, reply.indexOf("不要"))).toBe(reply.indexOf("不要"));
  const arabic = "تحميل https://example.com/api/v2؟لا تثبت الإصدار القديم.";
  expect(readAloudSourceAtShown(arabic, arabic, arabic.indexOf("لا"))).toBe(arabic.indexOf("لا"));
  expect(
    readAloudText(
      'See :codex-file-citation{path="/repo/src/app.ts" line_range_start=12}, then :codex-followup[run the tests]{prompt="Run the tests"}.',
      true,
    ),
  ).toBe("See app.ts line 12, then run the tests.");
});

it("reads shortcut symbols as key names, leaving arrows in prose to the voice", () => {
  expect(readAloudText("Press ⌘K or `⌥⇧↓`, then ⎋. A → B.", true)).toBe(
    "Press Command K or Option Shift Down, then Escape. A → B.",
  );
});

it("reads emoji by the names it is given, mapped back to the emoji", () => {
  const markdown = "Done 🎉, all pass 👍.";
  const names: Record<string, string> = { "🎉": "party popper", "👍": "thumbs up" };
  const speech = readAloudSpeech(markdown, true, { emoji: (emoji) => names[emoji] });
  expect(speech.text).toBe("Done party popper, all pass thumbs up.");
  expect(speech.sources[speech.text.indexOf("popper")]).toBe(markdown.indexOf("🎉") + 1);
  expect(readAloudText(markdown, true)).toBe(markdown);
});

it("ends every heading, list item, and table row as its own sentence", () => {
  const text = [
    "## Next steps",
    "1. Run the tests\n2. Push the branch:\n   - check CI",
    "| File | Change |\n| --- | --- |\n| a.ts | Adds `x` |",
    "See (the docs)",
  ].join("\n\n");
  expect(readAloudText(text, true)).toBe(
    "Next steps.\nRun the tests.\nPush the branch:\ncheck CI.\nFile, Change.\na.ts, Adds x.\nSee (the docs).",
  );
  expect(readAloudText("- هل فشل الاختبار؟\n- ٹیسٹ ناکام ہوا۔", true)).toBe(
    "هل فشل الاختبار؟\nٹیسٹ ناکام ہوا۔",
  );
  expect(readAloudText("- 「成功！」\n- 『完了。』」\n- （测试通过。）", true)).toBe(
    "「成功！」\n『完了。』」\n（测试通过。）",
  );
});

it("reads only cells within the table's header columns", () => {
  const markdown = [
    "| Type | Meaning |",
    "| --- | --- |",
    "| `string | null` | nullable value |",
    "| a | b | extra |",
    "| only |",
    "| text | value |",
  ].join("\n");
  expect(readAloudText(markdown, true)).toBe(
    "Type, Meaning.\n`string, null`.\na, b.\nonly.\ntext, value.",
  );
});

it("keeps a space the reply has before a mark, dropping only the padding it does not", () => {
  expect(readAloudText("Tout est prêt&nbsp;?", true)).toBe("Tout est prêt ?");
  expect(readAloudText("Go to https://example.com, now", true)).toBe("Go to example.com, now.");
  expect(readAloudText("| a | ? |\n| - | - |\n| b | c |", true)).toBe("a, ?\nb, c.");
});

it("maps each spoken word back to its markdown, leaving added punctuation unmapped", () => {
  const markdown =
    "# Findings\n\nUse **readAloud** and `message.id`.\nNext  line\n\nTom &amp; Jerry\n\n| a | b |\n| - | - |\n| c | d |\n\n```ts\ncode();\n```";
  const speech = readAloudSpeech(markdown, false);
  const source = (word: string) => {
    const at = speech.text.indexOf(word);
    const mapped = speech.sources.slice(at, at + word.length);
    return markdown.slice(Math.min(...mapped), Math.max(...mapped) + 1);
  };
  expect(source("readAloud")).toBe("readAloud");
  expect(source("message.id")).toBe("message.id");
  expect(source("code();")).toBe("code();");
  expect(source("Next line")).toBe("Next  line");
  expect(speech.sources[speech.text.indexOf("Findings.") + "Findings".length]).toBe(-1);
  expect(speech.sources[speech.text.indexOf("c, d") + 1]).toBe(-1);
  expect(
    speech.blocks.map((block) => [
      speech.text.slice(block.spokenStart, block.spokenEnd),
      markdown.slice(block.sourceStart, block.sourceEnd),
    ]),
  ).toEqual([
    ["Findings.", "# Findings"],
    [
      "Use readAloud and message.id.\nNext line.",
      "Use **readAloud** and `message.id`.\nNext  line",
    ],
    ["Tom & Jerry.", "Tom &amp; Jerry"],
    ["a, b.", "| a | b |"],
    ["c, d.", "| c | d |"],
    ["code();", "```ts\ncode();\n```"],
  ]);
});

it("locates a spoken word by markdown range and by its repeats in the block", () => {
  const markdown = "Intro.\n\nThe cat saw the **cat**.";
  const speech = readAloudSpeech(markdown, true);
  const second = speech.text.lastIndexOf("cat.");
  const position = readAloudPosition(speech, second, second + "cat.".length);
  expect(position).toEqual({
    block: {
      start: markdown.indexOf("The"),
      end: markdown.length,
      first: { text: "The", occurrence: 0 },
      last: { text: "cat.", occurrence: 0 },
    },
    word: {
      start: markdown.lastIndexOf("cat"),
      end: markdown.length,
      cue: { text: "cat.", occurrence: 0 },
    },
  });
  const cat = speech.text.indexOf("cat");
  expect(readAloudPosition(speech, second, second + 3)?.word.cue).toEqual({
    text: "cat",
    occurrence: 1,
  });
  expect(readAloudPosition(speech, cat, cat + 3)?.word.cue).toEqual({ text: "cat", occurrence: 0 });
  const alert = readAloudSpeech("> [!WARNING]\n> Check the logs.", true);
  expect(readAloudPosition(alert, 0, "Check".length)?.block.first).toEqual({
    text: "Check",
    occurrence: 0,
  });
  expect(spokenWordAt(speech.text, speech.text.indexOf("saw") + 1)).toEqual({
    start: speech.text.indexOf("saw"),
    end: speech.text.indexOf("saw") + 3,
  });
  // Occurrences follow the page: cells and lines apart, and bare addresses in full.
  for (const [reply, word, occurrence] of [
    ["| 1 | 2 | 12 |\n| - | - | - |", "12", 0],
    ["Log\\\nin with your Login", "Login", 0],
    ["See https://example.com/docs/setup then run setup", "setup", 1],
    ["See http://localhost:3773/threads/env/setup then run setup", "setup", 0],
  ] as const) {
    const split = readAloudSpeech(reply, true, { appOrigins: ["http://localhost:3773"] });
    const at = split.text.lastIndexOf(word);
    expect(readAloudPosition(split, at, at + word.length)?.word.cue).toEqual({
      text: word,
      occurrence,
    });
  }
  const ar = "قال (هل فشل؟)نعم، كان مشغولا.";
  expect(spokenWordAt(ar, ar.indexOf("نعم"))).toEqual({
    start: ar.indexOf("نعم"),
    end: ar.indexOf(" كان"),
  });
});

it("cues a file's name and lines where its path holds them, and leaves out the words only said", () => {
  const markdown = "See [app.ts](src/app.ts#L12) and `lib/b.ts:10-20` to line 20 of app.ts";
  const speech = readAloudSpeech(markdown, false);
  expect(speech.text).toBe("See app.ts line 12 and b.ts lines 10 to 20 to line 20 of app.ts.");
  const word = (text: string, last = false) => {
    const at = last ? speech.text.lastIndexOf(text) : speech.text.indexOf(text);
    return readAloudPosition(speech, at, at + text.length)?.word;
  };
  expect(word("app.ts")).toEqual({
    start: markdown.indexOf("app.ts#"),
    end: markdown.indexOf("#"),
    cue: { text: "app.ts", occurrence: 0 },
  });
  expect(word("12")?.cue).toEqual({ text: "12", occurrence: 0 });
  expect(word("20")).toEqual({
    start: markdown.indexOf("20"),
    end: markdown.indexOf("20") + 2,
    cue: { text: "20", occurrence: 0 },
  });
  expect(word("line")?.cue).toBeNull();
  expect(word("lines")?.cue).toBeNull();
  expect(word("to")?.cue).toBeNull();
  // The reply's own words are counted without the ones only said before them.
  expect(word("to", true)?.cue).toEqual({ text: "to", occurrence: 0 });
  expect(word("line", true)?.cue).toEqual({ text: "line", occurrence: 0 });
  expect(word("20", true)?.cue).toEqual({ text: "20", occurrence: 1 });
  expect(word("app.ts", true)?.cue).toEqual({ text: "app.ts", occurrence: 1 });
  // A reference link is read from its first definition, its said words cued like an inline link's.
  const reference = "See [app.ts][a].\n\n[a]: src/app.ts#L12\n[a]: src/app.ts#L99";
  const referenced = readAloudSpeech(reference, false);
  expect(referenced.text).toBe("See app.ts line 12.");
  const cue = (text: string) => {
    const at = referenced.text.indexOf(text);
    return readAloudPosition(referenced, at, at + text.length)?.word.cue;
  };
  expect(cue("app.ts")).toEqual({ text: "app.ts", occurrence: 0 });
  expect(cue("12")).toEqual({ text: "12", occurrence: 0 });
  expect(cue("line")).toBeNull();
});

it("leaves rendered formulas out of the cues a renderer searches its text for", () => {
  const markdown = "Predict the start of word $i$.";
  const math = (tex: string) => (tex === "i" ? "i" : undefined);
  const speech = readAloudSpeech(markdown, true, { math });
  const formula = speech.text.lastIndexOf("i");
  const position = readAloudPosition(speech, formula, formula + 1);
  // The rendered paragraph's text ends "word ." since the formula shows as math.
  expect(position?.block.last).toEqual({ text: ".", occurrence: 0 });
  expect(position?.word.cue).toBeNull();
  // Shown as TeX without math rendering, the formula is text like any other.
  const plain = readAloudSpeech(markdown, true);
  const tex = plain.text.indexOf("$i$");
  expect(readAloudPosition(plain, tex, tex + 3)?.word.cue).toEqual({ text: "$i$", occurrence: 0 });
});

it("cues a decoded address by the escapes it shows", () => {
  const markdown = "See https://github.com/o/docs/blob/main/caf%C3%A9.md for details.";
  const speech = readAloudSpeech(markdown, true);
  expect(speech.text).toBe("See café.md in docs for details.");
  const name = speech.text.indexOf("café.md");
  expect(readAloudPosition(speech, name, name + "café.md".length)?.word.cue).toEqual({
    text: "caf%C3%A9.md",
    occurrence: 0,
  });
  // Every word of a name with a space is cued by the whole name, not the branch it repeats.
  const branch =
    "See https://github.com/o/docs/blob/main/main%20file.md, then %E6%97%A5%20%E7%89%88.";
  const words = readAloudSpeech(branch, true);
  expect(words.text).toBe("See main file.md in docs, then %E6%97%A5%20%E7%89%88.");
  for (const word of ["main", "file.md"]) {
    const at = words.text.indexOf(word);
    expect(readAloudPosition(words, at, at + word.length)?.word.cue).toEqual({
      text: "main%20file.md",
      occurrence: 0,
    });
  }
  const japanese = readAloudSpeech(
    "Open https://github.com/o/docs/blob/main/%E6%97%A5%E6%9C%AC%E8%AA%9E%20%E7%89%88 now.",
    true,
  );
  const last = japanese.text.indexOf("版");
  expect(readAloudPosition(japanese, last, last + 1)?.word.cue).toEqual({
    text: "%E6%97%A5%E6%9C%AC%E8%AA%9E%20%E7%89%88",
    occurrence: 0,
  });
  const short = "See https://e.co/x%20hello world hello world";
  const address = readAloudSpeech(short, true);
  expect(address.text).toBe("See e.co/x hello world hello world.");
  const cues = ["e.co/x", "hello"].map((word) => {
    const at = address.text.indexOf(word);
    return readAloudPosition(address, at, at + word.length)?.word.cue?.text;
  });
  expect(cues).toEqual(["e.co/x%20hello", "x%20hello"]);
  // The words decoded in the address do not take the place of the same words after it.
  const later = short.lastIndexOf("hello");
  expect(readAloudSourceAtShown(short, short, later)).toBe(later);
});

it("leaves key and emoji names out of the cues, since renderers show the symbols", () => {
  const markdown = "Press ⌘K and pick a file, and a menu opens.";
  const speech = readAloudSpeech(markdown, true);
  const and = speech.text.indexOf(" and ") + 1;
  // The paragraph shows "⌘K", not "Command K", so this is its first "and".
  expect(readAloudPosition(speech, and, and + 3)?.word.cue).toEqual({ text: "and", occurrence: 0 });
  const command = speech.text.indexOf("Command");
  expect(readAloudPosition(speech, command, command + 7)?.word.cue).toBeNull();
  const party = readAloudSpeech("🎉 A party for all!", true, {
    emoji: (emoji) => (emoji === "🎉" ? "party popper" : undefined),
  });
  const word = party.text.lastIndexOf("party");
  expect(readAloudPosition(party, word, word + 5)?.word.cue).toEqual({
    text: "party",
    occurrence: 0,
  });
});

it("places words spoken for a block formula, which shows no text a renderer can search", () => {
  const markdown = "Euler wrote:\n\n$$\ne^{i\\pi} + 1 = 0\n$$\n\nAnd that was that.";
  const math = () => "e to the i pi plus one equals zero";
  const speech = readAloudSpeech(markdown, true, { math });
  const plus = speech.text.indexOf("plus");
  const position = readAloudPosition(speech, plus, plus + 4);
  const formula = { start: markdown.indexOf("$$"), end: markdown.lastIndexOf("$$") + 2 };
  expect(position?.block).toMatchObject({ ...formula, first: null, last: null });
  expect(position?.word.cue).toBeNull();
  expect(position?.word.start).toBeGreaterThanOrEqual(formula.start);
  expect(position?.word.end).toBeLessThanOrEqual(formula.end);
});

it("finds the block and word being read in text a renderer shows", () => {
  const markdown = [
    "# Plan",
    "Use **readAloud** and see [the docs](https://example.com).",
    "- First item\n- Second item",
    "| File | Change |\n| --- | --- |\n| a.ts | Adds `x` |",
    "```ts\ncode();\n```",
    "The cat saw the **cat**.",
  ].join("\n\n");
  const shown =
    "Plan\nUse readAloud and see the docs.\n• First item\n• Second item\nFile\tChange\na.ts\tAdds x\ncode();\nThe cat saw the cat.";
  const speech = readAloudSpeech(markdown, true);
  const locate = readAloudShownText(markdown, shown);
  const at = (spoken: string, from = 0) => {
    const start = speech.text.indexOf(spoken, from);
    const position = readAloudPosition(speech, start, start + spoken.length);
    if (!position) throw new Error(`no position for ${spoken}`);
    const found = locate(position);
    const slice = (range: { start: number; end: number } | null) =>
      range && shown.slice(range.start, range.end);
    return { block: slice(found.block), word: slice(found.word) };
  };
  expect(at("readAloud")).toEqual({ block: "Use readAloud and see the docs.", word: "readAloud" });
  expect(at("docs.")).toEqual({ block: "Use readAloud and see the docs.", word: "docs." });
  // The block is its whole line, marker included.
  expect(at("Second")).toEqual({ block: "• Second item", word: "Second" });
  expect(at("Adds")).toEqual({ block: "a.ts\tAdds x", word: "Adds" });
  expect(at("cat.")).toEqual({ block: "The cat saw the cat.", word: "cat." });

  // A renderer that shows only part of the reply still finds the words it shows.
  const tail = readAloudShownText(markdown, "The cat saw the cat.");
  const cat = speech.text.lastIndexOf("cat");
  const position = readAloudPosition(speech, cat, cat + 3);
  expect(position && tail(position)).toEqual({
    block: { start: 0, end: 20 },
    word: { start: 16, end: 20 },
  });
  const first = speech.text.indexOf("First");
  const elsewhere = readAloudPosition(speech, first, first + 5);
  expect(elsewhere && tail(elsewhere)).toEqual({ block: null, word: null });
});

it("finds words a renderer shows some other way between the words around them", () => {
  const markdown = [
    "Einstein wrote $E = mc^2$ in 1905.",
    "$x^2$",
    "See the `apps/web/src/ThreadList.tsx` file for the list.",
  ].join("\n\n");
  // Formulas show as attachments, and the file as a chip with its name.
  const shown = "Einstein wrote \uFFFC in 1905.\n\uFFFC\nSee the ThreadList file for the list.";
  const words: Record<string, string> = { "E = mc^2": "E equals m c squared", "x^2": "x squared" };
  const speech = readAloudSpeech(markdown, true, { math: (tex) => words[tex] });
  const locate = readAloudShownText(markdown, shown);
  const at = (spoken: string) => {
    const start = speech.text.indexOf(spoken);
    const position = readAloudPosition(speech, start, start + spoken.length);
    if (!position) throw new Error(`no position for ${spoken}`);
    const found = locate(position);
    const slice = (range: { start: number; end: number } | null) =>
      range && shown.slice(range.start, range.end);
    return { block: slice(found.block), word: slice(found.word) };
  };
  expect(at("squared")).toEqual({ block: "Einstein wrote \uFFFC in 1905.", word: "\uFFFC" });
  // A block of nothing but a formula still has a place.
  expect(at("x")).toEqual({ block: "\uFFFC", word: "\uFFFC" });
  expect(at("ThreadList.tsx")).toEqual({
    block: "See the ThreadList file for the list.",
    word: "ThreadList",
  });
});

it("matches the words beside a formula drawn as math", () => {
  const markdown = "It minimizes $L$ over $n$ samples.";
  const shown = "It minimizes \uFFFC over \uFFFC samples.";
  const speech = readAloudSpeech(markdown, true, { math: (tex) => tex.toLowerCase() });
  const locate = readAloudShownText(markdown, shown, { math: true });
  const at = (spoken: string) => {
    const start = speech.text.indexOf(spoken);
    const position = readAloudPosition(speech, start, start + spoken.length)!;
    const found = locate(position).word;
    return found && shown.slice(found.start, found.end);
  };
  expect(at("over")).toBe("over");
  expect(at("l")).toBe("\uFFFC");
  const alert = "> [!NOTE]\n> Check $x$\n> and $y$.";
  const alertShown = "Check \uFFFC\nand \uFFFC.";
  const alertSpeech = readAloudSpeech(alert, true, { math: (tex) => tex });
  const and = alertSpeech.text.indexOf("and");
  const found = readAloudShownText(alert, alertShown, { math: true })(
    readAloudPosition(alertSpeech, and, and + 3)!,
  ).word;
  expect(found && alertShown.slice(found.start, found.end)).toBe("and");
  // Without drawn math, the TeX words take the matches next to them.
  const word = readAloudShownText(
    markdown,
    shown,
  )(readAloudPosition(speech, speech.text.indexOf("over"), speech.text.indexOf("over") + 4)!).word;
  expect(word && shown.slice(word.start, word.end)).not.toBe("over");
});

it("resyncs on the first equal run ahead, however far the shown text has drifted", () => {
  const filler = (count: number) => Array.from({ length: count }, () => "aside").join(" ");
  const markdown = "One two three four. Five six seven eight.";
  const shown = `${filler(300)} One two zero. ${filler(300)} One two three four. ${filler(20)} Five six seven eight. Five six seven eight.`;
  const speech = readAloudSpeech(markdown, true);
  const locate = readAloudShownText(markdown, shown);
  const at = (spoken: string) => {
    const start = speech.text.indexOf(spoken);
    return locate(readAloudPosition(speech, start, start + spoken.length)!).word?.start;
  };
  expect(at("three")).toBe(shown.indexOf("three"));
  expect(at("six")).toBe(shown.indexOf("six"));
});

it("reads from a tapped word, else from the block of the line tapped", () => {
  const markdown = "Einstein wrote $E = mc^2$.\n\nNext paragraph.";
  const shown = "Einstein wrote \uFFFC.\nNext paragraph.";
  const speech = readAloudSpeech(markdown, true, { math: () => "E equals m c squared" });
  expect(speech.text).toContain("squared");
  expect(readAloudTapAtShown(markdown, shown, shown.indexOf("wrote"))).toEqual({
    from: markdown.indexOf("wrote"),
    word: true,
  });
  // Past the line's last matched word, the tap reads its block rather than the next one.
  expect(readAloudTapAtShown(markdown, shown, shown.indexOf("\uFFFC"))).toEqual({
    from: markdown.indexOf("Einstein"),
    word: false,
  });
  expect(readAloudTapAtShown(markdown, "\uFFFC", 0)).toBeNull();
});

it("maps a place in the text a renderer shows to the block reading starts from", () => {
  const markdown = [
    "# Plan",
    "Use **readAloud** here.",
    "- First item\n- Second item",
    "```ts\ncode();\n```",
    "Yes.",
    "Yes.",
  ].join("\n\n");
  const shown = "Plan\nUse readAloud here.\n• First item\n• Second item\ncode();\nYes.\nYes.";
  const speech = readAloudSpeech(markdown, true);
  const startsAt = (offset: number) => {
    const source = readAloudSourceAtShown(markdown, shown, offset);
    const block = source === null ? undefined : readAloudBlockFrom(speech, source);
    return block && speech.text.slice(block.spokenStart, block.spokenEnd);
  };
  expect(startsAt(shown.indexOf("readAloud"))).toBe("Use readAloud here.");
  // The bullet is not spoken, so it starts the item it marks.
  expect(startsAt(shown.indexOf("• Second"))).toBe("Second item.");
  // Repeated paragraphs keep their own place.
  expect(startsAt(shown.lastIndexOf("Yes."))).toBe("Yes.");
  expect(readAloudSourceAtShown(markdown, shown, shown.lastIndexOf("Yes."))).toBe(
    markdown.lastIndexOf("Yes."),
  );
  // A skipped code block starts the next block read.
  expect(readAloudBlockFrom(speech, markdown.indexOf("code();"))?.sourceStart).toBe(
    markdown.indexOf("Yes."),
  );
  expect(readAloudSourceAtShown(markdown, shown, shown.length)).toBeNull();
  expect(readAloudBlockFrom(speech, markdown.length)).toBeUndefined();
});

it("splits long replies without losing content or cutting surrogate pairs", () => {
  const text = "First sentence. " + "🙂".repeat(15) + " tail";
  const chunks = splitReadAloudText(text, 20);
  expect(chunks[0]).toBe("First sentence.");
  expect(chunks.every((chunk) => chunk.length <= 20)).toBe(true);
  expect(chunks.join("").replaceAll(" ", "")).toBe(text.replaceAll(" ", ""));
  expect(chunks.every((chunk) => !/[\uD800-\uDBFF]$/.test(chunk))).toBe(true);
  const padded = `  ${text}\n`;
  for (const span of splitReadAloudSpans(padded, 20))
    expect(padded.slice(span.start, span.start + span.text.length)).toBe(span.text);
  expect(splitReadAloudText('He said "Done." Then we (all) left.', 23)).toEqual([
    'He said "Done."',
    "Then we (all) left.",
  ]);
  const zh = "我修复了这个错误。测试全部通过。现在可以合并了。";
  expect(splitReadAloudText(zh, 20)).toEqual([
    "我修复了这个错误。测试全部通过。",
    "现在可以合并了。",
  ]);
  expect(splitReadAloudText("「『成功！』」次に進みます。", 10)).toEqual([
    "「『成功！』」",
    "次に進みます。",
  ]);
  expect(splitReadAloudText('"成功！""次に進みます。"', 10)).toEqual([
    '"成功！"',
    '"次に進みます。"',
  ]);
  const bn = readAloudText("টেস্ট শেষ। এবার কোড দেখো।", true);
  expect(splitReadAloudText(bn, 18)).toEqual(["টেস্ট শেষ।", "এবার কোড দেখো।"]);
  const ar = "هل فشل الاختبار؟ هل كان المنفذ مشغولا الآن؟";
  expect(splitReadAloudText(ar, 30)).toEqual(["هل فشل الاختبار؟", "هل كان المنفذ مشغولا الآن؟"]);
  // Audio spans must split at a space: alignment drops a word a span boundary cuts through.
  expect(splitReadAloudText("هل فشل الاختبار؟نعم كان المنفذ مشغولا", 30)).toEqual([
    "هل فشل الاختبار؟نعم كان",
    "المنفذ مشغولا",
  ]);
  expect(splitReadAloudText("Run the check on example.com now", 25)).toEqual([
    "Run the check on",
    "example.com now",
  ]);
  expect(splitReadAloudText('He said "Done." Then we left.', 14)).toEqual([
    "He said",
    '"Done."',
    "Then we left.",
  ]);
  expect(splitReadAloudText("هل فشل الاختبار؟نعم كان المنفذ مشغولا", 16)).toEqual([
    "هل فشل",
    "الاختبار؟نعم",
    "كان المنفذ",
    "مشغولا",
  ]);
  expect(splitReadAloudText("よし。次「成功！」次", 8)).toEqual(["よし。", "次「成功！」次"]);
});

it("picks speech up from the start of a word's sentence, unless that runs too long", () => {
  const text = "Done.\nReads the manifest first. Streams a terminal result.";
  expect(readAloudSentenceStart(text, text.indexOf("terminal"))).toBe(text.indexOf("Streams"));
  expect(readAloudSentenceStart(text, text.indexOf("manifest"))).toBe(text.indexOf("Reads"));
  expect(readAloudSentenceStart(text, 2)).toBe(0);
  for (const [spoken, word, sentence] of [
    ['It says "Done." Restart the server.', "server", "Restart"],
    ['It asks (“Ready?”) "Run the tests."', "tests", '"Run'],
    ["Fue «¿Listo?» Después seguimos.", "seguimos", "Después"],
    ["„Fertig!“ Danach läuft der Test.", "Test", "Danach"],
    ["Il dit « Terminé ! » Reprenez le test.", "test", "Reprenez"],
    ["Il dit « Terminé !\u202f» Reprenez.", "Reprenez", "Reprenez"],
    ["Done. “Next now.”", "now", "“Next"],
    ["测试通过了。现在可以合并。", "合并", "现在"],
    ["「成功！」次に進みます。", "進み", "次に"],
    ["هل فشل الاختبار؟ نعم، كان المنفذ مشغولا.", "المنفذ", "نعم"],
    ["هل فشل الاختبار؟نعم، كان المنفذ مشغولا.", "المنفذ", "نعم"],
    ['قال "هل فشل؟" نعم، كان المنفذ مشغولا.', "المنفذ", "نعم"],
    ["ٹیسٹ ناکام ہوا۔ سرور دوبارہ شروع کریں۔", "دوبارہ", "سرور"],
    ["টেস্ট শেষ। এবার কোড দেখো।", "কোড", "এবার"],
    ["श्लोक समाप्त॥ अब आगे पढ़ें॥", "आगे", "अब"],
  ] as const)
    expect(readAloudSentenceStart(spoken, spoken.indexOf(word))).toBe(spoken.indexOf(sentence));
  const long = `${"word ".repeat(100)}end`;
  expect(readAloudSentenceStart(long, long.indexOf("end"))).toBe(long.indexOf("end"));
});

it("does not end a sentence at the period of an abbreviation", () => {
  const sentences = (text: string) => {
    const ends = readAloudSentenceEnds(text);
    return ends.map((end, index) => text.slice(ends[index - 1] ?? 0, end));
  };
  for (const sentence of [
    "Use a search tool, e.g. ripgrep, to find it. ",
    "Ask Dr. Smith, i.e. the owner, vs. the team (approx. 5 people, No. 7). ",
    "Nimm z. B. ripgrep. ",
    "It needs Node 3.5 or v1.2. ",
  ])
    expect(sentences(`${sentence}Then stop.`)).toEqual([sentence, "Then stop."]);
  for (const sentence of [
    "Is it done? No. ",
    "The symbol for calcium is Ca. ",
    "The parser is written in C. ",
    "It runs at 5 p.m. ",
    "It can't. ",
    "Edit main.c. ",
  ])
    expect(sentences(`${sentence}Then stop.`).at(-1)).toBe("Then stop.");
  expect(sentences("Should we deploy? No. 3 tests failed.")).toEqual([
    "Should we deploy? ",
    "No. ",
    "3 tests failed.",
  ]);
  const numbered = "Done. See No. 7 first.";
  expect(readAloudSentenceStart(numbered, numbered.indexOf("7"))).toBe(numbered.indexOf("See"));
  expect(splitReadAloudText("It runs. Ask Dr. Smith now.", 20)).toEqual([
    "It runs.",
    "Ask Dr. Smith now.",
  ]);
});

it("keeps words separate across raw HTML line breaks", () => {
  const table = "| Step | Result |\n| --- | --- |\n| Run tests<br>Fix lint | Done |";
  expect(readAloudText(table, true)).toBe("Step, Result.\nRun tests.\nFix lint, Done.");
  const shown = "Step\nResult\nRun tests\nFix lint\nDone";
  expect(readAloudSourceAtShown(table, shown, shown.indexOf("Fix"))).toBe(table.indexOf("Fix"));
  expect(readAloudText("Alpha<br />Beta", true)).toBe("Alpha.\nBeta.");
});

it("reads a bare file path in prose as the chip it shows as, cued where the path holds it", () => {
  const markdown = "See /home/me/.t3/app.ts:42, then **/home/me/b.ts#L4-L9** and /api/users.json.";
  const speech = readAloudSpeech(markdown, false);
  expect(speech.text).toBe("See app.ts line 42, then b.ts lines 4 to 9 and /api/users.json.");
  const word = (text: string) => {
    const at = speech.text.indexOf(text);
    return readAloudPosition(speech, at, at + text.length)?.word;
  };
  expect(word("app.ts")).toEqual({
    start: markdown.indexOf("app.ts"),
    end: markdown.indexOf(":42"),
    cue: { text: "app.ts", occurrence: 0 },
  });
  // The comma after the path stays with the last word said for it.
  expect(word("42,")).toEqual({
    start: markdown.indexOf("42"),
    end: markdown.indexOf("42") + 3,
    cue: { text: "42,", occurrence: 0 },
  });
  expect(word("line")?.cue).toBeNull();
  expect(word("9")?.cue).toEqual({ text: "9", occurrence: 0 });
  // A table cell's path is a chip too.
  expect(readAloudText("| File |\n|---|\n| /tmp/a.ts:1 |", false)).toBe("File.\na.ts line 1.");
});

it("reads a path that is a link's label as written, since the label shows as the link", () => {
  expect(readAloudText("[/tmp/a.ts](https://example.com) then /tmp/a.ts", false)).toBe(
    "/tmp/a.ts then a.ts.",
  );
  expect(readAloudText("[`/tmp/a.ts`](https://example.com) then `/tmp/a.ts`", false)).toBe(
    "/tmp/a.ts then a.ts.",
  );
  expect(readAloudText("[see `/tmp/a.ts`][r] now\n\n[r]: https://example.com", false)).toBe(
    "see /tmp/a.ts now.",
  );
  expect(readAloudText("[see /tmp/a.ts][r] now\n\n[r]: https://example.com", false)).toBe(
    "see /tmp/a.ts now.",
  );
  expect(readAloudText('<a href="https://example.com">/tmp/a.ts</a> and /tmp/b.ts', false)).toBe(
    "/tmp/a.ts and b.ts.",
  );
});

it("reads a drive path in prose as a file only where the host shows it as one", () => {
  const markdown = "Open C:\\Users\\me\\.t3\\shot.png and C:/work/a.ts:3 too";
  expect(readAloudText(markdown, false)).toBe("Open shot.png and a.ts line 3 too.");
  expect(readAloudText(markdown, false, { windowsDrivePaths: false })).toBe(
    "Open C:\\Users\\me\\.t3\\shot.png and C:/work/a.ts:3 too.",
  );
});

it("places a bare path a renderer shows as a chip between the words around it", () => {
  const markdown = "See /home/me/app.ts:42 for the list.\n\nNow proceed here.";
  // A native view shows the chip as an attachment; the web shows its name and line.
  for (const chip of ["\uFFFC", "app.ts 42"]) {
    const shown = `See ${chip} for the list.\nNow proceed here.`;
    const speech = readAloudSpeech(markdown, false);
    const at = speech.text.indexOf("line");
    const position = readAloudPosition(speech, at, at + 4);
    const found = position && readAloudShownText(markdown, shown)(position);
    expect(found?.block).toEqual({ start: 0, end: shown.indexOf("\n") });
    expect(readAloudTapAtShown(markdown, shown, shown.indexOf("proceed"))).toEqual({
      from: markdown.indexOf("proceed"),
      word: true,
    });
    expect(readAloudSourceAtShown(markdown, shown, shown.indexOf("for"))).toBe(
      markdown.indexOf("for"),
    );
  }
});

it("matches a bare path to what a renderer shows without taking the prose beside it", () => {
  const place = (markdown: string, shown: string, word: string) => {
    const speech = readAloudSpeech(markdown, false);
    const at = speech.text.indexOf(word);
    const position = readAloudPosition(speech, at, at + word.length);
    return position && readAloudShownText(markdown, shown)(position).word;
  };
  // A native view that shows the path whole: the same path and words come twice.
  const twice = "See /tmp/app.ts:42, then /tmp/app.ts:42, then continue here.";
  expect(readAloudSourceAtShown(twice, twice, twice.indexOf("then"))).toBe(twice.indexOf("then"));
  expect(place(twice, twice, "then")).toEqual({ start: 20, end: 24 });
  expect(place(twice, twice, "line")).toEqual({ start: 4, end: 19 });
  // A native view that shows the chip as an attachment, before prose with the words said for it.
  const reply = "See /tmp/app.ts:42, then read line 42.";
  const shown = "See \uFFFC, then read line 42.";
  expect(readAloudTapAtShown(reply, shown, shown.indexOf("read"))).toEqual({
    from: reply.indexOf("read"),
    word: true,
  });
  expect(place(reply, shown, "read")).toEqual({ start: 12, end: 16 });
  // The chip's words land on the chip, with the lone word before it that nothing else places.
  expect(place(reply, shown, "line")).toEqual({ start: 0, end: 6 });
});
