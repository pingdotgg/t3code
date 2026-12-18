import { ComposerParts, useComposerController, type UiPlugin } from "@t3tools/plugin-api/ui";
import { useState } from "react";

import { draftActionIdentity } from "./identity.ts";

function InsertDraftAction() {
  const { snapshot, actions } = useComposerController();
  return (
    <ComposerParts.ActionButton
      disabled={!snapshot.canEdit}
      onClick={() => actions.appendText("Federated draft action")}
    >
      Insert fixture draft
    </ComposerParts.ActionButton>
  );
}

export const uiPlugin = {
  ...draftActionIdentity,
  target: "web",
  contributions: [
    { localId: "insert", kind: "toolbar", Component: InsertDraftAction },
    {
      localId: "validate",
      kind: "composer.intent.validate",
      validate: ({ snapshot, submissionTarget }) =>
        submissionTarget === "provider-turn" && snapshot.text.includes("[fixture-block]")
          ? {
              decision: "reject",
              message: "Remove [fixture-block] before sending this fixture draft.",
            }
          : { decision: "allow" },
    },
  ],
} satisfies UiPlugin;

export const runtimeIdentity = { useState, useComposerController, ComposerParts };
