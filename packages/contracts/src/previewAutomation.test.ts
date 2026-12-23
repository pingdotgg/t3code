import { describe, expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { PREVIEW_LEGACY_URL_MAX_LENGTH, PreviewNavStatus } from "./preview.ts";
import {
  PreviewAutomationEvaluateInput,
  PreviewAutomationNavigateInput,
  PreviewAutomationOpenInput,
} from "./previewAutomation.ts";

const decodeOpenInput = Schema.decodeSync(PreviewAutomationOpenInput);
const decodeNavigateInput = Schema.decodeSync(PreviewAutomationNavigateInput);
const decodeNavStatus = Schema.decodeSync(PreviewNavStatus);
const encodeNavStatus = Schema.encodeSync(PreviewNavStatus);

describe("PreviewAutomationEvaluateInput", () => {
  const decode = Schema.decodeUnknownExit(PreviewAutomationEvaluateInput);

  it("trims edge whitespace from the expression", () => {
    expect(decode({ expression: "1+1 " })).toEqual(Exit.succeed({ expression: "1+1" }));
    expect(decode({ expression: "\n1+1\n" })).toEqual(Exit.succeed({ expression: "1+1" }));
  });

  it("rejects a blank expression", () => {
    expect(Exit.isFailure(decode({ expression: " \n " }))).toBe(true);
  });
});

describe("preview URLs over 2,048 characters", () => {
  const url = `https://github.com/pingdotgg/t3code/issues/new?title=${"a".repeat(3000)}`;

  it("open in a tab", () => {
    expect(decodeOpenInput({ url }).url).toBe(url);
  });

  it("navigate a tab", () => {
    expect(decodeNavigateInput({ url }).url).toBe(url);
    expect(decodeNavigateInput({ target: { kind: "url", url } }).target).toEqual({
      kind: "url",
      url,
    });
  });

  it("are reported once loaded", () => {
    const status = { _tag: "Success", url, title: "New issue" } as const;
    expect(decodeNavStatus(status)).toEqual(status);
  });

  it("stay readable for clients that refuse a longer URL", () => {
    const status = { _tag: "Success", url, title: "New issue" } as const;
    const encoded = encodeNavStatus(status);
    expect(encoded).toEqual({
      ...status,
      url: url.slice(0, PREVIEW_LEGACY_URL_MAX_LENGTH),
      fullUrl: url,
    });
    expect(decodeNavStatus(encoded)).toEqual(status);
  });
});
