/**
 * A Clerk publishable key in a text: its prefix and the base64 of its host and "$". Hermes keeps strings one after another,
 * unseparated, so the prefix alone may be followed by letters of the next ones, and a key by more than its own.
 */
export function clerkKeys(text) {
  return [...text.matchAll(/\bpk_(?:live|test)_([A-Za-z0-9+/_-]{10,})/g)].filter(([, rest]) =>
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\$/i.test(Buffer.from(rest, "base64").toString("latin1")),
  );
}
