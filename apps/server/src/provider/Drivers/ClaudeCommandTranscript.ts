const CLAUDE_RECORD_TAG =
  /<(command-(?:message|name|args)|local-command-(?:stdout|stderr))>(.*?)<\/\1>\s*/gsy;

export type ClaudeCommandRecord =
  | { readonly kind: "prompt"; readonly text: string }
  | { readonly kind: "output"; readonly text: string };

export function claudeCommandRecord(text: string): ClaudeCommandRecord | null {
  const record = text.trim();
  if (!record.startsWith("<")) return null;

  const values = new Map<string, string>();
  let end = 0;
  for (const match of record.matchAll(CLAUDE_RECORD_TAG)) {
    const tag = match[1]!;
    if (tag.startsWith("local-command-")) {
      if (match[0].length !== record.length) return null;
      const output = match[2]!.trim();
      return { kind: "output", text: output === "(no content)" ? "" : output };
    }
    if (values.has(tag)) return null;
    values.set(tag, match[2]!);
    end += match[0].length;
  }

  const commandName = values.get("command-name");
  if (end !== record.length || commandName === undefined) return null;
  const name = commandName.replace(/^\//, "");
  const args = values.get("command-args")?.trim();
  const sigil =
    record.startsWith("<command-message>") && /^[a-zA-Z0-9][a-zA-Z0-9:_-]*$/.test(name) ? "$" : "/";
  return { kind: "prompt", text: args ? `${sigil}${name} ${args}` : `${sigil}${name}` };
}

/** Restores the dispatched prompt and keeps raw local output for the wire projection to present. */
export function claudeTranscriptUserText(text: string): string | null {
  const record = claudeCommandRecord(text);
  return record?.kind === "prompt" ? record.text : text;
}
