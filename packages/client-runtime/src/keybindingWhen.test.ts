import type { KeybindingWhenNode } from "@t3tools/contracts/keybindings";
import { describe, expect, it } from "vite-plus/test";
import { omitUnsetWhenConditions, unsetWhenCondition } from "./keybindingWhen.ts";

const id = (name: string): KeybindingWhenNode => ({ type: "identifier", name });
const not = (node: KeybindingWhenNode): KeybindingWhenNode => ({ type: "not", node });
const group = (
  type: "and" | "or",
  left: KeybindingWhenNode,
  right: KeybindingWhenNode,
): KeybindingWhenNode => ({ type, left, right });

describe("omitUnsetWhenConditions", () => {
  it("leaves the other conditions as they were, in either kind of group", () => {
    const authored = group("or", id("terminalFocus"), id("false"));
    for (const type of ["and", "or"] as const) {
      expect(omitUnsetWhenConditions(group(type, authored, unsetWhenCondition()))).toEqual(
        authored,
      );
      expect(omitUnsetWhenConditions(group(type, not(unsetWhenCondition()), authored))).toEqual(
        authored,
      );
    }
  });

  it("collapses a group that holds only unset rows", () => {
    const empty = group("or", unsetWhenCondition(), not(unsetWhenCondition()));
    expect(omitUnsetWhenConditions(empty)).toBeUndefined();
    expect(omitUnsetWhenConditions(group("and", not(id("terminalFocus")), not(empty)))).toEqual(
      not(id("terminalFocus")),
    );
  });
});
