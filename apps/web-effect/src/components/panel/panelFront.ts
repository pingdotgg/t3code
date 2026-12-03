import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { storedJson } from "../../lib/storage.ts";

/** The key DiffView saves a thread's right-panel tabs under. */
export const rightPanelStorageKey = (threadId: string) => `t3code.effect.rightPanel.${threadId}`;

const SavedFront = Schema.Struct({
  surfaces: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })),
  activeId: Schema.String,
});

/** The kind of tab in front of a thread's right panel, as DiffView last saved it. */
export const rightPanelFrontKind = (threadId: string): Effect.Effect<string | null> =>
  Effect.map(storedJson(rightPanelStorageKey(threadId), SavedFront).get, (saved) =>
    Option.match(saved, {
      onNone: () => null,
      onSome: ({ surfaces, activeId }) =>
        surfaces.find((surface) => surface.id === activeId)?.kind ?? null,
    }),
  );
