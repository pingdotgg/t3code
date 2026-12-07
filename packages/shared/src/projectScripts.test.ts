import { describe, expect, it } from "vite-plus/test";

import { projectScriptTerminalInput } from "./projectScripts.ts";

describe("projectScriptTerminalInput", () => {
  it("leaves the shell open by default", () => {
    expect(projectScriptTerminalInput("pnpm test")).toBe(" pnpm test\r");
  });

  it("exits the shell only when the command succeeds", () => {
    expect(projectScriptTerminalInput("pnpm test", { closeOnSuccess: true })).toBe(
      " pnpm test && exit\r",
    );
  });

  it("drops a trailing terminator so the exit stays valid syntax", () => {
    expect(projectScriptTerminalInput("echo ok; ", { closeOnSuccess: true })).toBe(
      " echo ok && exit\r",
    );
  });
});
