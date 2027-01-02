// Whole-token match: "someone@example.com" must not count as naming "one@example.com".
export function labelNamesEmail(label: string, email: string): boolean {
  return label
    .toLowerCase()
    .split(/[\s()<>,;[\]]+/)
    .includes(email.toLowerCase());
}

export function accountLabelWithEmail(
  label: string | null | undefined,
  email: string | null | undefined,
): string {
  const shown = label ?? "";
  if (!email || (shown && labelNamesEmail(shown, email))) return shown;
  return [shown, email].filter(Boolean).join(" · ");
}
