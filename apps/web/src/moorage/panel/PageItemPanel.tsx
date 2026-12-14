/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { XIcon } from "lucide-react";
import { Suspense } from "react";

import { Button } from "~/components/ui/button";
import type { WorkRowView } from "../products/model";
import { useProducts } from "../products/store";
import { Gone, WorkItemView } from "./MoorageSurfaceContent";
import { setOpenMode } from "./openMode";
import { PagePanel, type ItemPlace } from "./PagePanel";
import { findItem, itemName } from "./workItem";
import type { WhereActions } from "./WorkItemWhere";

/** The item the page's address names, beside its list, over it, or in a window. */
export function PageItemPanel({
  openKey,
  place,
  list,
  onMove,
  onClose,
  ...where
}: WhereActions & {
  /** The open item, as `project:number`. */
  readonly openKey: string;
  readonly place: ItemPlace;
  readonly list: ReadonlyArray<WorkRowView>;
  readonly onMove: (row: WorkRowView) => void;
  readonly onClose: () => void;
}) {
  const row = findItem(useProducts(), openKey);
  return (
    <PagePanel
      place={place}
      name={row ? itemName(row) : null}
      areaLabel="Open item"
      row={`[data-work-item="${CSS.escape(openKey)}"]`}
      onClose={onClose}
    >
      {row ? (
        <Suspense>
          <WorkItemView
            row={row}
            list={list}
            mode={place.narrow ? null : place.mode}
            covers={place.narrow}
            onMode={setOpenMode}
            onMove={onMove}
            onClose={onClose}
            {...where}
          />
        </Suspense>
      ) : (
        <div className="flex items-start justify-between p-1">
          <Gone>This item is gone.</Gone>
          <Button size="icon-sm" variant="ghost" aria-label="Close item" onClick={onClose}>
            <XIcon />
          </Button>
        </div>
      )}
    </PagePanel>
  );
}
