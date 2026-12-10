import { describe, expect, it } from "vite-plus/test";

import {
  deriveVenatorWorkspaceFolder,
  formatVenatorPromptPath,
} from "./composerVenatorPrompt.logic";

describe("composerVenatorPrompt.logic", () => {
  it("extracts the workspace folder basename for POSIX and Windows paths", () => {
    expect(deriveVenatorWorkspaceFolder("/Users/tarek/code/vanator-ADE")).toBe("vanator-ADE");
    expect(deriveVenatorWorkspaceFolder("/Users/tarek/code/vanator-ADE/")).toBe("vanator-ADE");
    expect(deriveVenatorWorkspaceFolder("E:\\vanator-ADE")).toBe("vanator-ADE");
    expect(deriveVenatorWorkspaceFolder("C:\\Users\\tarek\\projects\\my-app\\")).toBe("my-app");
    expect(deriveVenatorWorkspaceFolder("E:\\code/mixed-slashes/")).toBe("mixed-slashes");
  });

  it("formats ~/project-folder and falls back to ~ when no folder is available", () => {
    expect(formatVenatorPromptPath("/workspace/venator")).toBe("~/venator");
    expect(formatVenatorPromptPath("E:\\vanator-ADE")).toBe("~/vanator-ADE");
    expect(formatVenatorPromptPath("/")).toBe("~");
    expect(formatVenatorPromptPath("\\")).toBe("~");
    expect(formatVenatorPromptPath("C:\\")).toBe("~");
    expect(formatVenatorPromptPath("C:/")).toBe("~");
    expect(formatVenatorPromptPath("~")).toBe("~");
    expect(formatVenatorPromptPath("   ")).toBe("~");
    expect(formatVenatorPromptPath(null)).toBe("~");
    expect(formatVenatorPromptPath(undefined)).toBe("~");
  });
});
