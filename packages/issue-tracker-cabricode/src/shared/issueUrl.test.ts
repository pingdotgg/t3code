import { expect, it } from "@effect/vitest";

import { parseCabriCodeIssueUrl } from "./issueUrl.ts";

it("reads the scope, key and instance from an issue URL", () => {
  expect(
    parseCabriCodeIssueUrl(new URL("https://Cloud.example.com:8443/cabricode/issue/WEB_2-12?x=1")),
  ).toEqual({
    host: "cabricode",
    workspace: "cloud.example.com:8443",
    scope: "WEB_2",
    key: "WEB_2-12",
  });
});

it.each([
  "http://cloud.example.com/cabricode/issue/WEB-12",
  "https://cloud.example.com/issue/WEB-12",
  "https://cloud.example.com/cabricode/issue/web-12",
  "https://cloud.example.com/cabricode/issue/WEB-0",
  "https://cloud.example.com/cabricode/issue/WEB-12/edit",
])("ignores %s", (url) => {
  expect(parseCabriCodeIssueUrl(new URL(url))).toBeNull();
});
