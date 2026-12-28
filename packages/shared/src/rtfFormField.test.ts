import { describe, expect, it } from "vite-plus/test";
import { rtfFormFieldChoices } from "./rtfFormField.ts";

const FIELD = String.raw`{\field{\*\fldinst { FORMDROPDOWN {\*\formfield{\fftype2CHOICE{\*\ffl Red}{\*\ffl Green}}}}}{\fldrslt RESULT}}`;

// Style 1 is hidden and style 2 sets no visibility.
const STYLES = new Map([
  [1, { hiddenText: true }],
  [2, {}],
]);

function shown(choice: string, result = "") {
  const source = FIELD.replace("CHOICE", choice).replace("RESULT", result);
  const entry = rtfFormFieldChoices(source, STYLES)(source.indexOf("\\fldinst ") + 9);
  return typeof entry === "number" ? source.slice(entry, source.indexOf("}", entry)) : entry;
}

describe("RTF drop-down form fields", () => {
  it("finds the chosen entry, or the default one until an entry is picked", () => {
    expect(shown(String.raw`\ffres1`)).toBe("Green");
    expect(shown(String.raw`\ffres0\ffdefres1`)).toBe("Red");
    expect(shown(String.raw`\ffres25\ffdefres1`)).toBe("Green");
    expect(shown(String.raw`\ffdefres1`)).toBe("Green");
    expect(shown("")).toBe("Red");
    expect(shown(String.raw`\ffres2`)).toBeUndefined();
  });

  it("leaves a field alone when it caches result text", () => {
    expect(shown(String.raw`\ffres1`, String.raw`{\b  }{\*\bkmkstart colour}`)).toBe("Green");
    for (const unseen of [
      String.raw`{\*\do\dptxbx{\dptxbxtext{\pict\pngblip 123456}}}`,
      String.raw`{\*\do\dptxbx{\dptxbxtext \v Hidden}}`,
      String.raw`{\*\do\dptxbx{\dptxbxtext \deleted Deleted}}`,
      String.raw`{\*\do\dptxbx{\dptxbxtext\cs1 {\cs2 Hidden}}}`,
      String.raw`{\shprslt{\*\do\dptxbx{\dptxbxtext Hidden}}}`,
    ])
      expect(shown(String.raw`\ffres1`, unseen)).toBe("Green");
    for (const result of [
      "Green",
      String.raw`{\b \'fc}`,
      String.raw`\u252?`,
      String.raw`\~`,
      String.raw`\emdash`,
      String.raw`{\*\cs7 Green}`,
      String.raw`{\shp{\*\shpinst{\shptxt Green}}}`,
      String.raw`{\*\do\dptxbx{\dptxbxtext Green}}`,
      String.raw`{\*\do\dptxbx{\dptxbxtext{\v Hidden}\v\v0 Green}}`,
      String.raw`{\*\do\dptxbx{\dptxbxtext\cs1 {\plain\cs2 Green}}}`,
    ])
      expect(shown(String.raw`\ffres1`, result)).toBeUndefined();
  });

  it("stops at binary data whose length does not fit the document", () => {
    for (const length of ["-6", "-1", "99", "99999999999999999999"]) {
      expect(shown(String.raw`\ffres1`, String.raw`\bin${length} `)).toBeUndefined();
      expect(shown(String.raw`\ffres1\bin${length} `)).toBeUndefined();
    }
    expect(shown(String.raw`\ffres1`, String.raw`\bin3 {{{`)).toBe("Green");
  });
});
