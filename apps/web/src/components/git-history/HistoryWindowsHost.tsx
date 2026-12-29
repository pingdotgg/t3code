import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { lazy, Suspense } from "react";
import { createPortal } from "react-dom";
import { traceRenderError } from "~/observability/renderErrorTrace";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { historyWindowsAtom } from "./windows";

const Workspace = lazy(() =>
  import("./HistoryWorkspace").then((module) => ({ default: module.HistoryWorkspace })),
);

const Review = lazy(() =>
  import("./DiffReview").then((module) => ({ default: module.DiffReview })),
);

export function HistoryWindowsHost() {
  const gt = useGT();
  const windows = useAtomValue(historyWindowsAtom);
  return windows.map((entry) =>
    entry.container
      ? createPortal(
          <RenderErrorBoundary
            onError={(error, info) => traceRenderError("web.gitWindow.render", error, info)}
            fallback={
              <p className="p-4 text-sm text-muted-foreground">
                {gt("Git window could not be displayed. Close this window and try again.")}
              </p>
            }
          >
            <Suspense
              fallback={
                <p className="p-4 text-sm text-muted-foreground">{gt("Loading Git window…")}</p>
              }
            >
              {entry.review ? (
                <Review
                  target={entry.target}
                  review={entry.review}
                  container={entry.window.document.body}
                />
              ) : (
                <Workspace target={entry.target} container={entry.window.document.body} />
              )}
            </Suspense>
          </RenderErrorBoundary>,
          entry.container,
          entry.key,
        )
      : null,
  );
}
