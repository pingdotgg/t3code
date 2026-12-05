export function normalizedUsageHubUrl(value: string): string {
  try {
    const url = new URL(value.trim());
    if (url.hostname === "localhost" || url.hostname === "[::1]") url.hostname = "127.0.0.1";
    return `${url.origin}${url.pathname.replace(/(?:\/management\.html)?\/*$/i, "")}`;
  } catch {
    return value.trim().replace(/\/+$/, "");
  }
}

// Hub header windows retain provider keys; ordinary provider readings have only a kind.
export function isHubWindowCopy(
  model: { readonly id: string; readonly kind: string; readonly resetsAt?: string | undefined },
  account: { readonly id: string; readonly kind: string; readonly resetsAt?: string | undefined },
): boolean {
  if (model.resetsAt !== account.resetsAt) return false;
  return account.id.startsWith("quota:")
    ? model.id.slice(model.id.lastIndexOf(":") + 1) ===
        account.id.slice(account.id.lastIndexOf(":") + 1)
    : model.kind === account.kind;
}
