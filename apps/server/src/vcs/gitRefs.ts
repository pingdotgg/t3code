import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";

// `--short` and `--abbrev-ref` print `heads/<name>` when a tag shares the branch's name, so
// branch reads take the full ref and strip the prefix themselves.
export function branchNameFromHeadRef(value: string): string | null {
  const ref = trimAsciiWhitespace(value);
  return ref.startsWith("refs/heads/") && ref.length > "refs/heads/".length
    ? ref.slice("refs/heads/".length)
    : null;
}
