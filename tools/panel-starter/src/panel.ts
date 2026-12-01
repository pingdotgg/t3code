import { notesStore } from "@/notes";
import { definePanel, defineTool, t } from "@conn/panel-sdk";

// This file is the single source of truth for the panel: `bun run manifest` writes
// conn-panel.json from it, the UI calls these handlers, and so do agents through Conn.
export const panel = definePanel({
  id: "starter-panel",
  name: "Starter Panel",
  icon: "puzzle",
  entry: "dist/index.html",
  tools: {
    add_note: defineTool({
      description:
        "Add a note for the current Conn thread and return it with the thread's note count.",
      input: t.object({
        text: t.string({
          minLength: 1,
          maxLength: 280,
          nonBlank: true,
          description: "The note text. Leading and trailing whitespace is removed.",
        }),
        tone: t.default(
          t.enum(["info", "success", "warning"], { description: "Color of the note." }),
          "info",
        ),
      }),
      handler({ text, tone }, { context }) {
        const note = notesStore.add(context.ownerKey, text.trim(), tone);
        return {
          note,
          ownerKey: context.ownerKey,
          count: notesStore.list(context.ownerKey).length,
        };
      },
    }),
  },
});
