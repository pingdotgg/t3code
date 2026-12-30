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

it("keeps a split number range that a change verb leads and a new clause follows", () => {
  expect(format("Bump the retries from 5 to 10, 15 is too many.")).toBe(
    "Bump the retries from 5 to 10, 15 is too many.",
  );
  expect(format("The limit went from 10 to 20, 30 won't fit.")).toBe(
    "The limit went from 10 to 20, 30 won't fit.",
  );
});

it("formats a split range before a verb when no change verb leads its clause", () => {
  expect(format("The team meeting from 18 to 20, 30 is cancelled.")).toBe(
    "The team meeting from 18:00 to 20:30 is cancelled.",
  );
  expect(format("Dinner from 18 to 20, 30 works for me.")).toBe(
    "Dinner from 18:00 to 20:30 works for me.",
  );
  expect(format("The meeting we set for Friday from 18 to 20, 30 is cancelled.")).toBe(
    "The meeting we set for Friday from 18:00 to 20:30 is cancelled.",
  );
  expect(format("The update call from 18 to 20, 30 is cancelled.")).toBe(
    "The update call from 18:00 to 20:30 is cancelled.",
  );
  expect(format("The DJ set from 18 to 20, 30 was great.")).toBe(
    "The DJ set from 18:00 to 20:30 was great.",
  );
  expect(format("We bumped the retries, so the call from 18 to 20, 30 is cancelled.")).toBe(
    "We bumped the retries, so the call from 18:00 to 20:30 is cancelled.",
  );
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
