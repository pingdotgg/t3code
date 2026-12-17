export function formatGraphContext(output: string, truncated: boolean): string {
  const body = output.trim();
  return `Graph context:\n\`\`\`\n${body}${truncated ? "\n[truncated]" : ""}\n\`\`\`\n`;
}
