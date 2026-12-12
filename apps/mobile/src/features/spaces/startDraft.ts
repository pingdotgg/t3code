import { msg } from "gt-react-native";
import { errorDisplayMessage } from "@t2code/client-runtime/errors";
import type { SpaceRootReorder } from "@t2code/client-runtime/spaces";
import type { SpacePageSummary, SpaceSummary } from "@t2code/contracts/spaces";

import { m } from "../../i18n/messages";

export type DraftAskOutcome =
  | { readonly status: "sent" }
  | { readonly status: "interrupted" }
  | { readonly status: "failed"; readonly message: string };

export type DraftOutcome =
  | { readonly status: "started"; readonly page: SpacePageSummary }
  | { readonly status: "interrupted"; readonly page: SpacePageSummary }
  | { readonly status: "failed"; readonly page: SpacePageSummary | null; readonly message: string };

/** Creates the empty page unless an earlier try already did, then hands it to `ask`; the page stays when the ask fails or is interrupted. */
export async function startDraft(input: {
  readonly owner: Pick<SpaceRootReorder, "createRootPage" | "getSnapshot">;
  readonly space: SpaceSummary;
  readonly title: string;
  readonly created: SpacePageSummary | null;
  readonly ask: (page: SpacePageSummary) => Promise<DraftAskOutcome>;
}): Promise<DraftOutcome> {
  let page = input.created;
  if (page === null) {
    const creation = await input.owner.createRootPage(input.space, input.title, []).then(
      () => null,
      (cause: unknown) => cause,
    );
    page = creation === null ? (input.owner.getSnapshot().libraryResult?.page ?? null) : null;
    if (page === null)
      return {
        status: "failed",
        page: null,
        message:
          (creation === null ? null : errorDisplayMessage(creation, m)) ??
          m(msg("Couldn’t create the page. Try again.")),
      };
  }
  const outcome = await input.ask(page);
  if (outcome.status === "sent") return { status: "started", page };
  return outcome.status === "interrupted"
    ? { status: "interrupted", page }
    : { status: "failed", page, message: outcome.message };
}
