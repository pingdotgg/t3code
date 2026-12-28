import {
  STUDIO_APPS,
  STUDIO_APPS_LICENCE,
  type StudioPackCredit,
  studioAppSourceUrl,
} from "@t3tools/contracts/studio";

/** Notes the catalog doesn't carry, shown under a pack's credit; the copy lives in the dialog. */
export type StudioCreditNote = "sample-provenance";

export interface StudioCreditRow {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  /** Shown exactly as given: a licence may require this text word for word. */
  readonly attribution: string | null;
  readonly licence: string;
  readonly licenceUrl: string | null;
  readonly sourceUrl: string;
  readonly note: StudioCreditNote | null;
}

// GeneralUser GS's licence says its author cannot be fully sure where every sample came from.
const PACK_NOTES: Readonly<Record<string, StudioCreditNote>> = {
  "generaluser-gs": "sample-provenance",
};

/** The Craft apps' credits, then each installed pack's, by name. */
export function studioCreditRows(packs: ReadonlyArray<StudioPackCredit>): {
  readonly apps: ReadonlyArray<StudioCreditRow>;
  readonly packs: ReadonlyArray<StudioCreditRow>;
} {
  return {
    apps: STUDIO_APPS.map((app) => ({
      id: app.id,
      name: app.name,
      version: app.version,
      attribution: null,
      licence: STUDIO_APPS_LICENCE,
      licenceUrl: null,
      sourceUrl: studioAppSourceUrl(app),
      note: null,
    })),
    packs: packs
      .map((pack) => ({
        id: pack.id,
        name: pack.name,
        version: pack.version,
        attribution: pack.attribution,
        licence: pack.licence,
        licenceUrl: pack.licenceUrl,
        sourceUrl: pack.sourceUrl,
        note: PACK_NOTES[pack.id] ?? null,
      }))
      .toSorted((left, right) => left.name.localeCompare(right.name)),
  };
}
