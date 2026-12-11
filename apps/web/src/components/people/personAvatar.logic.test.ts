import { describe, expect, it } from "vite-plus/test";

import { personInitials, personToneIndex } from "./personAvatar.logic";

describe("personInitials", () => {
  it("takes the first letter of the first and last word", () => {
    expect(personInitials("Amara Okafor")).toBe("AO");
    expect(personInitials("Mary Jane Watson")).toBe("MW");
  });

  it("gives one letter for a single word, as the pull request avatar always did", () => {
    expect(personInitials("biruk")).toBe("B");
    expect(personInitials("ghost")).toBe("G");
  });

  it("upper-cases and ignores surrounding or repeated whitespace", () => {
    expect(personInitials("  amara \t  okafor  ")).toBe("AO");
  });

  it("keeps a whole character, not half of a surrogate pair", () => {
    expect(personInitials("𠮷野")).toBe("𠮷");
    expect(personInitials("Émile Zola")).toBe("ÉZ");
  });

  it("shows a question mark for a missing, empty or blank name", () => {
    expect(personInitials(null)).toBe("?");
    expect(personInitials("")).toBe("?");
    expect(personInitials(" \n\t ")).toBe("?");
  });
});

describe("personToneIndex", () => {
  it("is the 32-bit FNV-1a hash of the name, modulo the six tones", () => {
    // Reference hashes: "a" 0xe40c292c and "foobar" 0xbf9cf968 are the published FNV-1a vectors;
    // the rest were computed with an independent implementation.
    expect(personToneIndex("a")).toBe(4);
    expect(personToneIndex("foobar")).toBe(4);
    expect(personToneIndex("amara okafor")).toBe(3);
    expect(personToneIndex("biruk")).toBe(2);
    expect(personToneIndex("octocat")).toBe(0);
  });

  it("gives the same tone for the same person however the name is cased or padded", () => {
    expect(personToneIndex("  Amara Okafor ")).toBe(personToneIndex("amara okafor"));
    expect(personToneIndex("BIRUK")).toBe(2);
  });

  it("stays within the six tones and uses all of them", () => {
    const indexes = Array.from({ length: 100 }, (_, i) => personToneIndex(`user${i}`));
    expect(indexes.every((index) => Number.isInteger(index) && index >= 0 && index <= 5)).toBe(
      true,
    );
    expect(new Set(indexes)).toEqual(new Set([0, 1, 2, 3, 4, 5]));
  });

  it("puts a missing, empty or blank name on the neutral tone", () => {
    expect(personToneIndex(null)).toBe(5);
    expect(personToneIndex("")).toBe(5);
    expect(personToneIndex("   ")).toBe(5);
  });
});
