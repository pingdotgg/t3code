import { expect, it } from "vite-plus/test";

import { atomize, DASHES } from "./atoms.ts";
import { formatClockText } from "./clock.ts";
import type { Asr, Config } from "./config.ts";
import { decodeLine, type Logits } from "./decode.ts";
import { ProtectedTerms } from "./safety.ts";

const format = (text: string) => formatClockText(text, new ProtectedTerms());

it("formats a dotted clock after meet at when more words follow", () => {
  expect(format("meet at 2.30")).toBe("meet at 2:30");
  expect(format("let's meet at 2.30 tomorrow")).toBe("let's meet at 2:30 tomorrow");
});

it("keeps amounts and ranges after meet at", () => {
  expect(format("meet at 2.30 GB")).toBe("meet at 2.30 GB");
  expect(format("meet at 3.10 to 3.11 later")).toBe("meet at 3.10 to 3.11 later");
});

it("does not leak a sentence-ending version lead into a military time", () => {
  expect(format("Ship the release. At 1830 UTC.")).toBe("Ship the release. At 18:30 UTC.");
  expect(format("Ship the release at 1830 UTC.")).toBe("Ship the release at 1830 UTC.");
});

it("does not leak a sentence-ending version lead into a split range", () => {
  expect(format("Ship the release. From 18 to 20, 30.")).toBe(
    "Ship the release. From 18:00 to 20:30.",
  );
  expect(format("Ship the release from 18 to 20, 30.")).toBe("Ship the release from 18 to 20, 30.");
});

it("does not leak meet across a sentence boundary into a dotted clock", () => {
  expect(format("We should meet. At 2.30 tomorrow")).toBe("We should meet. At 2.30 tomorrow");
});

it("formats the start of a dotted range whose end carries the meridiem", () => {
  expect(format("from 2.30 to 3.45 pm")).toBe("from 2:30 to 3:45 pm");
  expect(format("between 2.30 and 3.45 p.m.")).toBe("between 2:30 and 3:45 p.m.");
  expect(format("9.00 – 10.30 am")).toBe("9:00 – 10:30 am");
  expect(format("bump the version from 2.30 to 3.45 pm")).toBe(
    "bump the version from 2.30 to 3:45 pm",
  );
});

it("keeps a number before a deadline that has no range opener", () => {
  expect(format("keep the price at 2.30 through 5.15 pm")).toBe(
    "keep the price at 2.30 through 5:15 pm",
  );
  expect(format("stay on python 3.11 until 4.30 pm")).toBe("stay on python 3.11 until 4:30 pm");
  expect(format("install 3.10 and 2.30 pm works")).toBe("install 3.10 and 2:30 pm works");
  expect(format("pass the constructor 2 arguments and meet at 2.30 tomorrow")).toBe(
    "pass the constructor 2 arguments and meet at 2:30 tomorrow",
  );
});

it("formats dotted clock times and ranges anchored by a timezone or local time", () => {
  expect(format("2.30 UTC")).toBe("2:30 UTC");
  expect(format("9.30 local time")).toBe("9:30 local time");
  expect(format("2.30 my time")).toBe("2:30 my time");
  expect(format("from 2.30 to 3.45 UTC")).toBe("from 2:30 to 3:45 UTC");
  expect(format("2.30 to 3.45 your time")).toBe("2:30 to 3:45 your time");
  expect(format("between 9.00 and 10.30 EST")).toBe("between 9:00 and 10:30 EST");
});

it("keeps version, amount and punctuated numbers before a timezone", () => {
  expect(format("version 2.30 UTC")).toBe("version 2.30 UTC");
  expect(format("port 2.30 UTC")).toBe("port 2.30 UTC");
  expect(format("priced 2.30 UTC")).toBe("priced 2.30 UTC");
  expect(format("2.30, UTC")).toBe("2.30, UTC");
  expect(format("Ship the release at 2.30 UTC.")).toBe("Ship the release at 2.30 UTC.");
  expect(format("bump the version from 2.30 to 3.45 UTC")).toBe(
    "bump the version from 2.30 to 3:45 UTC",
  );
  expect(format("keep the price at 2.30 through 5.15 UTC")).toBe(
    "keep the price at 2.30 through 5:15 UTC",
  );
});

it("formats both ends of a military range anchored by a timezone or local time", () => {
  expect(format("1830 to 1930 UTC")).toBe("18:30 to 19:30 UTC");
  expect(format("Done. 0900 to 1700 local time.")).toBe("Done. 09:00 to 17:00 local time.");
  expect(format("1830 – 1930 UTC")).toBe("18:30 – 19:30 UTC");
  expect(format("from 1830 - 1930 local time")).toBe("from 18:30 - 19:30 local time");
});

it("keeps the start of a military range that has no opener, zone or valid end", () => {
  expect(format("port 1830 to 1930 UTC")).toBe("port 1830 to 19:30 UTC");
  expect(format("priced 1830 to 1930 UTC")).toBe("priced 1830 to 19:30 UTC");
  expect(format("Limit connections to 1500 until 1930 UTC.")).toBe(
    "Limit connections to 1500 until 19:30 UTC.",
  );
  expect(format("bump the version from 1830 - 1930 UTC")).toBe(
    "bump the version from 1830 - 19:30 UTC",
  );
  expect(format("1830 to 1840. UTC is the default.")).toBe("1830 to 1840. UTC is the default.");
  expect(format("1800 to 1900 hours")).toBe("1800 to 1900 hours");
  expect(format("from 1830 to 2960 UTC")).toBe("from 1830 to 2960 UTC");
  expect(format("between 1830 and 2960 UTC")).toBe("between 1830 and 2960 UTC");
  expect(format("from 1800 to 1900 hours")).toBe("from 1800 to 1900 hours");
});

it("formats a military time or split range after a label that ends in a version word", () => {
  expect(format("Time of release: 1830 UTC.")).toBe("Time of release: 18:30 UTC.");
  expect(format("Time of release: 18 to 20, 30 UTC.")).toBe("Time of release: 18:00 to 20:30 UTC.");
});

const zeros = (length: number) => Array<number>(length).fill(0);
const oneHot = (length: number, index: number) => {
  const values = zeros(length);
  values[index] = 20;
  return values;
};

const decodeWithPunctEdit = (
  text: string,
  edit: number,
  options?: { asr?: Asr; targetAtom?: number; dropAtom?: number },
) => {
  const atoms = atomize(text);
  const target =
    options?.targetAtom ??
    atoms.items.findIndex((item) => [...DASHES].some((ch) => item.trailingSep.includes(ch)));
  const weight = Array.from({ length: 9 }, () => zeros(131));
  const bias = zeros(9);
  weight[edit]![0] = 20;
  const config: Config = {
    maxSeqLen: 64,
    expectedFoldedMatmuls: 0,
    actionCrf: {
      start: zeros(15),
      end: zeros(15),
      trans: Array.from({ length: 15 }, () => zeros(15)),
    },
    punctPair: { weight, bias },
    prefixTokens: false,
    decode: () => ({
      keepBias: 0,
      minSpanProb: 0.5,
      minPunctEditProb: 0.95,
      minNonseamPunctEditProb: 0.85,
      minCaseEditProb: 0.95,
      deleteOpeners: false,
      useItn: true,
    }),
  };
  const logits: Logits[] = atoms.items.map((_, index) => {
    const left = zeros(64);
    if (index === target) left[0] = 1;
    return {
      action: oneHot(15, options?.dropAtom === index ? 3 : 0),
      left,
      right: zeros(64),
      case: oneHot(4, 0),
      span: oneHot(11, 0),
    };
  });
  return decodeLine(atoms, logits, config, options?.asr ?? "qwen3", new ProtectedTerms()).text;
};

it("avoids double spaces when replacing or dropping a spaced dash", () => {
  expect(decodeWithPunctEdit("We should ship it — then rest.", 2)).toBe(
    "We should ship it, then rest.",
  );
  expect(decodeWithPunctEdit("We should ship it – then rest.", 3)).toBe(
    "We should ship it. then rest.",
  );
  expect(decodeWithPunctEdit("We should ship it — then rest.", 1)).toBe(
    "We should ship it then rest.",
  );
  expect(decodeWithPunctEdit("We should ship it — then rest.", 2, { asr: "apple" })).toBe(
    "We should ship it, then rest.",
  );
  expect(decodeWithPunctEdit("We should ship it — — then rest.", 2)).toBe(
    "We should ship it, then rest.",
  );
  expect(decodeWithPunctEdit("We should ship it  —  then rest.", 2)).toBe(
    "We should ship it, then rest.",
  );
  expect(decodeWithPunctEdit("We should ship it\t—\tthen rest.", 2)).toBe(
    "We should ship it, then rest.",
  );
  expect(decodeWithPunctEdit("We should ship it — um then rest.", 2, { dropAtom: 4 })).toBe(
    "We should ship it, then rest.",
  );
  expect(
    decodeWithPunctEdit("We should ship it — um then rest.", 2, { asr: "parakeet", dropAtom: 4 }),
  ).toBe("We should ship it, then rest.");
  expect(decodeWithPunctEdit("We should ship it —", 2)).toBe("We should ship it,");
  expect(decodeWithPunctEdit("We should ship it — ", 1)).toBe("We should ship it");
  expect(decodeWithPunctEdit("We should ship it — then rest.", 0)).toBe(
    "We should ship it — then rest.",
  );
});

it("keeps unspaced dash, CJK, quote, and non-dash double-space behavior", () => {
  expect(decodeWithPunctEdit("We should ship it—then rest.", 2)).toBe(
    "We should ship it, then rest.",
  );
  expect(decodeWithPunctEdit("We should ship it—then rest.", 1)).toBe(
    "We should ship it then rest.",
  );
  expect(decodeWithPunctEdit("你好—世界", 2)).toBe("你好—世界");
  expect(decodeWithPunctEdit("ship—世界", 2)).toBe("ship,世界");
  expect(decodeWithPunctEdit("ship — 世界", 2)).toBe("ship, 世界");
  expect(decodeWithPunctEdit("café — naïve", 2)).toBe("café, naïve");
  expect(decodeWithPunctEdit('ship "it" — then rest.', 2)).toBe('ship "it," then rest.');
  expect(decodeWithPunctEdit("— then rest.", 0)).toBe("— then rest.");
  expect(decodeWithPunctEdit("a,  b — c", 3, { targetAtom: 0 })).toBe("a.  b — c");
  expect(decodeWithPunctEdit("a  b", 2, { targetAtom: 0, asr: "parakeet" })).toBe("a,  b");
});
