/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { Spinner } from "~/components/ui/spinner";
import { observeIntersection } from "~/lib/observeIntersection";

/** The end of a list that goes on. It asks for the next part a little before it comes into view. */
export function ReadMore({ onNear }: { readonly onNear: () => void }) {
  return (
    <div className="relative flex h-12 items-center justify-center gap-2 text-xs text-muted-foreground">
      <Spinner aria-hidden size="sm" />
      Loading more
      <span
        ref={(element) =>
          element === null
            ? undefined
            : observeIntersection(element, ({ isIntersecting }) => isIntersecting && onNear())
        }
        className="pointer-events-none absolute bottom-0 left-0 h-[60rem] w-px"
      />
    </div>
  );
}
