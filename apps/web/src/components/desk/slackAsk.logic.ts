const withoutLinks = (text: string) => text.toLowerCase().replace(/https?:\/\/\S+/g, "");

export const asksForReply = (text: string) =>
  /\?/.test(withoutLinks(text)) ||
  /\b(approve|can you|could you|please|ok to|sign.?off|decide|thoughts|wdyt|lmk|let me know)\b/.test(
    withoutLinks(text),
  );

export const asksEvan = (text: string) => /\bevan\b/.test(text.toLowerCase()) && asksForReply(text);

export const readableSlackText = (text: string, evanUserId: string) =>
  text
    .replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id: string) =>
      id === evanUserId ? "@evan" : "@someone",
    )
    .replace(/<#[A-Z0-9]+\|([^>]*)>/g, "#$1")
    .replace(/<([^>|]+)\|([^>]*)>/g, "$2")
    .replace(/<((?:https?|mailto):[^>]+)>/g, "$1")
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
