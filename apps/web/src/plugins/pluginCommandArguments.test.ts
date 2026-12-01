import { describe, expect, it } from "vite-plus/test";

import { commandArgumentChoices, detectCommandArgumentTrigger } from "./pluginCommandArguments";

describe("plugin command arguments", () => {
  it("starts after the command name and covers only the argument being typed", () => {
    expect(detectCommandArgumentTrigger("/fast ", 6)).toMatchObject({
      kind: "slash-argument",
      command: "fast",
      query: "",
      rangeStart: 6,
      rangeEnd: 6,
    });
    expect(detectCommandArgumentTrigger("intro\n/fast of", 14)).toMatchObject({
      command: "fast",
      query: "of",
      rangeStart: 12,
      rangeEnd: 14,
    });
    expect(detectCommandArgumentTrigger("/fast on extra", 14)).toBeNull();
  });

  it("filters enumerated values and leaves placeholders free text", () => {
    expect(
      commandArgumentChoices({ name: "fast", input: { hint: "[on|off|status]" } }, "o"),
    ).toEqual(["on", "off"]);
    expect(
      commandArgumentChoices({ name: "dump", input: { hint: "[dump [raw]|plan]" } }, ""),
    ).toEqual(["dump", "plan"]);
    expect(commandArgumentChoices({ name: "open", input: { hint: "<path>" } }, "")).toEqual([]);
  });
});
