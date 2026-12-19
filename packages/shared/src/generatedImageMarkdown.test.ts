import { expect, it } from "vite-plus/test";

import { appendGeneratedImageEmbeds } from "./generatedImageMarkdown.ts";

it.each([
  {
    name: "appends each new image once",
    text: "Done.",
    saved: ["/tmp/a.png", "/tmp/b.png", "/tmp/a.png"],
    expected: "Done.\n\n![](</tmp/a.png>)\n\n![](</tmp/b.png>)",
  },
  {
    name: "skips images the reply already shows",
    text: String.raw`![A](</tmp/a b.png>) ![B](c:\Users\me\.codex\b.png) ![C][a\*b] ![D][unc]

[a\*b]: c:\Users\me\.codex\c.png
[unc]: <\\HOST\Share\d.png>

![E](file://host/share/e.png)`,
    saved: [
      "/tmp/a b.png",
      String.raw`C:\Users\Me\.codex\b.png`,
      String.raw`C:\Users\Me\.codex\c.png`,
      String.raw`\\host\share\d.png`,
      String.raw`\\HOST\SHARE\e.png`,
      "/tmp/C.png",
    ],
    expected: String.raw`![A](</tmp/a b.png>) ![B](c:\Users\me\.codex\b.png) ![C][a\*b] ![D][unc]

[a\*b]: c:\Users\me\.codex\c.png
[unc]: <\\HOST\Share\d.png>

![E](file://host/share/e.png)

![](</tmp/C.png>)`,
  },
  {
    name: "an embed spelled with a dot segment counts as shown",
    text: "![](/tmp/./demo.png) ![](/tmp/x/../b.png)",
    saved: ["/tmp/demo.png", "/tmp/b.png"],
    expected: "![](/tmp/./demo.png) ![](/tmp/x/../b.png)\n\n![](</tmp/b.png>)",
  },
  {
    name: "dot segments never merge a different or network path",
    text: "![](/tmp/./demo.png%20) ![](//tmp/demo.png)",
    saved: ["/tmp/demo.png", "/.//tmp/demo.png"],
    expected:
      "![](/tmp/./demo.png%20) ![](//tmp/demo.png)\n\n![](</tmp/demo.png>)\n\n![](</.//tmp/demo.png>)",
  },
  {
    name: "Windows, UNC and reserved characters keep their path",
    text: "",
    saved: [
      String.raw`C:\Users\me\a b#1.png`,
      String.raw`\\host\share\a.png`,
      "/tmp/a#b?100%25&copy;\\!\n<x>.png",
    ],
    expected:
      "![](<C:/Users/me/a b%231.png>)\n\n![](<file://host/share/a.png>)\n\n![](</tmp/a%23b%3F100%2525%26copy;%5C!%0A\\<x\\>.png>)",
  },
])("generated image embeds: $name", ({ text, saved, expected }) => {
  const result = appendGeneratedImageEmbeds(text, saved);
  expect(result).toBe(expected);
  // Clients read every appended embed back as its saved file.
  expect(appendGeneratedImageEmbeds(result, saved)).toBe(result);
});
