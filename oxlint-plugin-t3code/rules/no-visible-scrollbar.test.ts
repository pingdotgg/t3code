import { describe } from "@effect/vitest";
import { createOxlintRuleHarness } from "../test/utils.ts";
const rule = createOxlintRuleHarness("t3code/no-visible-scrollbar");
describe("t3code/no-visible-scrollbar", () => {
  rule.valid(
    "allows scrolling without forcing tracks",
    'const classes = "overflow-x-auto scrollbar-none overscroll-contain";',
  );
  rule.invalid("rejects forced scrolling", 'const classes = "overflow-scroll";');
  rule.invalid("rejects axis variants", 'const classes = "md:overflow-x-scroll";');
  rule.invalid("rejects template classes", "const classes = `overflow-y-scroll ${extra}`;");
  rule.invalid("rejects scrollbar utilities", 'const classes = "scrollbar-thin";');
  rule.invalid("rejects automatic width", 'const classes = "scrollbar-auto";');
  rule.invalid("rejects arbitrary widths", 'const classes = "[scrollbar-width:thin]";');
  rule.invalid("rejects arbitrary automatic width", 'const classes = "[scrollbar-width:auto]";');
  rule.invalid("rejects explicit inline width", 'const style = {scrollbarWidth: "thin"};');
});
