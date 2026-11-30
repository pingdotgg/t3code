import type { ComposerContextRecord } from "@t3tools/contracts";

export function slackChipUrl(record: ComposerContextRecord): string | null {
  if (record.kind !== "slack" || !("permalink" in record)) return null;
  const { permalink } = record;
  return typeof permalink === "string" && permalink.startsWith("https://") ? permalink : null;
}
