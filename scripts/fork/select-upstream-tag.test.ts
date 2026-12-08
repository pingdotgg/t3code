import { expect, it } from "vite-plus/test";

import { selectUpstreamTag } from "./select-upstream-tag.ts";

it("compares run numbers as numbers", () => {
  expect(
    selectUpstreamTag(["v0.1.14-nightly.20261207.9999", "v0.1.14-nightly.20261207.10000"]),
  ).toBe("v0.1.14-nightly.20261207.10000");
});

it("compares the version before the date and run number", () => {
  expect(
    selectUpstreamTag(["v0.1.15-nightly.20261201.5000", "v0.1.14-nightly.20261207.5864"]),
  ).toBe("v0.1.15-nightly.20261201.5000");
});

const otherShapes = [
  "v0.1.14",
  "v0.1.15-preview.20261207.6000",
  "nightly-v0.1.14-nightly.20261201.5000",
  "v0.1.14-nightly.2026120.5900",
  "v0.1.14-nightly.20261207.5864.1",
  "0.1.14-nightly.20261207.5864",
];

it("ignores names that are not exact nightly tags", () => {
  expect(selectUpstreamTag(otherShapes)).toBeUndefined();
  expect(selectUpstreamTag([...otherShapes, "v0.1.13-nightly.20261101.100"])).toBe(
    "v0.1.13-nightly.20261101.100",
  );
});

it("returns undefined for an empty list", () => {
  expect(selectUpstreamTag([])).toBeUndefined();
});
