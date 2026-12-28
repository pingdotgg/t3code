import { expect, it } from "@effect/vitest";

import { describeClientError } from "./clientErrorReporting";

it("describes a real error by its class and app frames, and a missing one not at all", () => {
  expect(describeClientError(null)).toBeUndefined();
  expect(describeClientError(undefined)).toBeUndefined();

  const error = new TypeError("private message");
  error.stack =
    "TypeError: private message\n    at open (https://app.example.test/assets/index-abc.js:12:3)";
  expect(describeClientError(error)).toEqual({
    errorTag: "TypeError",
    appFrames: ["assets/index-abc.js:12"],
  });
});
