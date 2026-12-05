import { expect, it } from "vite-plus/test";

import { inlineCommandInput, inlineCommandOutputText } from "./inlineTerminal";

it("hides interactive shell startup banners and prompts from command output", () => {
  const raw = [
    "shell startup banner",
    "Linux 7.0.0-44-generic",
    "JaKooLit Version:",
    "saad@host:/workspace/apps/server$ printf 'inline command ran\\n'",
    "inline command ran",
    "saad@host:/workspace/apps/server$ ",
  ].join("\n");

  expect(
    inlineCommandOutputText(raw, "printf 'inline command ran\\n'", "/workspace/apps/server"),
  ).toBe("inline command ran");
});

it("keeps matching text when it is real command output", () => {
  const raw = "startup banner\n$ echo ready\nLinux 7.0.0-44-generic\n$ ";

  expect(inlineCommandOutputText(raw, "echo ready", "/workspace/apps/server")).toBe(
    "Linux 7.0.0-44-generic",
  );
});

it("does not show startup output before the command echo arrives", () => {
  expect(
    inlineCommandOutputText(
      "shell startup banner\nLinux 7.0.0-44-generic",
      "echo ready",
      "/workspace",
    ),
  ).toBe("");
});

it("removes a two-line Oh My Zsh powerline prompt and its startup banner", () => {
  const command = "printf 'inline command ran\\n'";
  const raw = [
    "JaKooLit Version: Linux 7.0.0-44-generic",
    "\u001b[44m /workspace/apps/server \ue0b0\u001b[0m",
    `\ue0b0 ${command}\r`,
    "inline command ran\r",
    "\u001b[44m /workspace/apps/server \ue0b0\u001b[0m",
    "\ue0b0 ",
  ].join("\n");
  expect(inlineCommandOutputText(raw, command, "/workspace/apps/server")).toBe(
    "inline command ran",
  );
});

it("recognizes the echoed command before terminal cursor redraws are normalized", () => {
  const raw = "$ echo ready\r\n\u001b[?2004l\rready\r\n\u001b[?2004h/workspace$ ";
  expect(inlineCommandOutputText(raw, "echo ready", "/workspace")).toBe("ready");
});

it("keeps command output that does not end with a newline", () => {
  const raw = "/workspace$ printf hello\r\nhello/workspace$ ";
  expect(inlineCommandOutputText(raw, "printf hello", "/workspace")).toBe("hello");
});

it("excludes shell startup and prompt hooks using execution markers", () => {
  const command = "printf 'ready' # user comment";
  const invocation = inlineCommandInput(command, "/bin/zsh");
  const start = invocation.match(/__T3_INLINE_\w+_START__/u)?.[0];
  const end = invocation.match(/__T3_INLINE_\w+_END__/u)?.[0];
  expect(start).toBeDefined();
  expect(end).toBeDefined();
  const raw = `startup banner\r\n${invocation}\r\n${start}\r\nready${end}\r\nprompt_segment:5: character not in range\r\nFri 4 Dec\r\n/workspace  `;
  expect(inlineCommandOutputText(raw, command, "/workspace")).toBe("ready");
  expect(inlineCommandOutputText(`startup banner\r\n${invocation}`, command, "/workspace")).toBe(
    "",
  );
});

it("quotes commands for PowerShell and preserves unsupported shell input", () => {
  const command = "Write-Output 'ready'";
  expect(inlineCommandInput(command, "C:\\Program Files\\PowerShell\\7\\pwsh.exe")).toContain(
    "Invoke-Expression 'Write-Output ''ready'''",
  );
  expect(inlineCommandInput(command, "cmd.exe")).toBe(`${command}\r`);
});
