import {
  ComposerParts,
  useComposerController,
  type ComposerSurfaceProps,
  type UiPlugin,
} from "@t3tools/plugin-api/ui";
import { useState } from "react";

import { composerLayoutIdentity } from "./identity.ts";
import styles from "./composer.module.css";

function ComposerFrame({ Original }: ComposerSurfaceProps) {
  const { snapshot } = useComposerController();
  if (snapshot.text.includes("[fixture-crash]")) {
    throw new Error("Composer layout fixture requested a rendering failure.");
  }
  return (
    <div
      className={styles.frame}
      data-testid="federated-composer-layout"
      data-draft-key={snapshot.draftKey}
    >
      <span className={styles.summary} data-testid="federated-composer-summary">
        {snapshot.text.length} characters · {snapshot.attachmentCount} attachments
      </span>
      <Original />
    </div>
  );
}

function CompactComposer({ parts }: ComposerSurfaceProps) {
  return (
    <div className={styles.compact} data-testid="federated-composer-compact">
      <parts.Toolbar />
      <parts.Controls />
    </div>
  );
}

export const uiPlugin = {
  ...composerLayoutIdentity,
  target: "web",
  contributions: [
    { localId: "frame", kind: "decorator", Component: ComposerFrame },
    { localId: "compact", kind: "replacement", Component: CompactComposer },
  ],
} satisfies UiPlugin;

export const runtimeIdentity = { useState, useComposerController, ComposerParts };
