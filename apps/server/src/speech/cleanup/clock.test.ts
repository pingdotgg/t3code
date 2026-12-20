import { expect, it } from "vite-plus/test";

import { formatClockText } from "./clock.ts";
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

it("formats the start time of a dotted range when the end time is anchored", () => {
  expect(format("2.30 to 3.45 pm")).toBe("2:30 to 3:45 pm");
  expect(format("between 2.30 and 3.45 p.m.")).toBe("between 2:30 and 3:45 p.m.");
  expect(format("9.00 – 10.30 am")).toBe("9:00 – 10:30 am");
  expect(format("I am free 2.30 to 3.45 pm")).toBe("I am free 2:30 to 3:45 pm");
  expect(format("2.30 to 3.45 pm and 4.15 to 5.00 pm")).toBe("2:30 to 3:45 pm and 4:15 to 5:00 pm");
  expect(format("from 2.30 until 3.45 pm")).toBe("from 2:30 until 3:45 pm");
  expect(format("keep the price at 2.30 until 5.15 pm")).toBe(
    "keep the price at 2.30 until 5:15 pm",
  );
  expect(format("stay on python 3.11 until 4.30 pm")).toBe("stay on python 3.11 until 4:30 pm");
  expect(format("version 2.30 to 3.45 pm")).toBe("version 2.30 to 3:45 pm");
  expect(format("from 2.30 to 3.45 dollars")).toBe("from 2.30 to 3.45 dollars");
  expect(formatClockText("2.30 to 3.45 pm", new ProtectedTerms(["3.45"]))).toBe("2.30 to 3.45 pm");
  expect(format("2.30 to. 3.45 pm")).toBe("2.30 to. 3:45 pm");
});
