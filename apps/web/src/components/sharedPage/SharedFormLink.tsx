import { T } from "gt-react";
import { lazy, Suspense } from "react";

const SharedFormPage = lazy(() =>
  import("./database/SharedForm").then((module) => ({ default: module.SharedFormPage })),
);

/** The whole viewer for a form link: one form, no page, breadcrumb or other blocks. */
export function SharedFormLink({ credential }: { readonly credential: string }) {
  return (
    <div className="mx-auto w-full max-w-xl px-6 pt-10 pb-24">
      <Suspense
        fallback={
          <p role="status" className="py-24 text-center text-muted-foreground text-sm">
            <T>Loading form…</T>
          </p>
        }
      >
        <SharedFormPage credential={credential} standalone />
      </Suspense>
    </div>
  );
}
