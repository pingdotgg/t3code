export function formatGraphContext(output: string, truncated: boolean): string {
  const body = output.trim();
  // oxlint-disable-next-line t3code/no-untranslated-copy -- composer text for the agent, not UI copy
  return `Graph context:\n\`\`\`\n${body}${truncated ? "\n[truncated]" : ""}\n\`\`\`\n`;
}
