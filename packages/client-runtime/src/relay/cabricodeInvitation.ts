/** Sent with `/sign-up/email` by someone who was invited. */
export const INVITATION_HEADER = "x-cabricode-invitation-id";

/** The ID in a pasted invitation: the ID itself, or a link that carries it or ends in it. */
export function parseInvitationId(input: string): string | null {
  const text = input.trim();
  if (!/^https?:\/\//i.test(text)) return /^[\w-]+$/.test(text) ? text : null;
  try {
    const url = new URL(text);
    const id =
      url.searchParams.get("id") ??
      url.searchParams.get("invitationId") ??
      url.searchParams.get("invitation") ??
      url.pathname.split("/").findLast(Boolean) ??
      "";
    return /^[\w-]+$/.test(id) ? id : null;
  } catch {
    return null;
  }
}
