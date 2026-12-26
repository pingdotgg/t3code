/** Text from the server, with its `commands` and `paths` set as code. */
export function InlineCodeText({ children }: { readonly children: string }) {
  const parts = children.split("`");
  // An odd backtick is prose, not a delimiter.
  if (parts.length % 2 === 0) return children;
  return parts.map((part, index) =>
    index % 2 === 0 ? (
      part
    ) : (
      // oxlint-disable-next-line react/no-array-index-key -- Parts of one string have no other identity.
      <code key={index} className="font-mono text-foreground">
        {part}
      </code>
    ),
  );
}
