import { T, Var } from "gt-react";
/** The query returned only the first groups of a view that has more. */
export function GroupsTruncatedNote({ count }: { readonly count: number }) {
  return (
    <p role="status" className="px-1 text-xs text-muted-foreground">
      <T>
        Showing the first <Var>{count}</Var> groups
      </T>
    </p>
  );
}
