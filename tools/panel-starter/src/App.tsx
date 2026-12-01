import { useState, useSyncExternalStore, type FormEvent } from "react";

import { type NoteTone, notesStore } from "@/notes";
import { panel } from "@/panel";
import type { ConnPanelClient } from "@conn/panel-sdk";
import { useConnHost } from "@conn/panel-sdk/react";

type Client = ConnPanelClient<typeof panel.definition.tools>;

const TONES: readonly NoteTone[] = ["info", "success", "warning"];
// Shown next to the editor; the schema's limit is what actually enforces it, in code points.
const MAX_NOTE_LENGTH = panel.definition.tools.add_note.input.shape.text.json.maxLength as number;

export function App({ client }: { client: Client }) {
  const host = useConnHost(client);
  const ownerKey = host.context.ownerKey;
  const notes = useSyncExternalStore(notesStore.subscribe, () => notesStore.list(ownerKey));
  const [text, setText] = useState("");
  const [tone, setTone] = useState<NoteTone>("info");
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    try {
      await client.call("add_note", { text, tone });
      setText("");
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return (
    <main className="panel">
      <header className="panel-header">
        <h1>{panel.definition.name}</h1>
        <span className="badge" data-testid="mode">
          {host.mode === "embedded" ? "Embedded in Conn" : "Standalone"}
        </span>
      </header>

      <dl className="context" data-testid="context">
        <dt>Owner</dt>
        <dd data-testid="owner-key">{ownerKey}</dd>
        <dt>Thread</dt>
        <dd>{host.context.threadId ?? "none"}</dd>
        <dt>Theme</dt>
        <dd data-testid="appearance">{host.theme?.appearance ?? "default"}</dd>
      </dl>

      <form className="composer" onSubmit={submit}>
        <label htmlFor="note-text">Note</label>
        <textarea
          id="note-text"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="Write a note, or ask an agent to call add_note"
          rows={3}
        />
        <div className="row">
          <span className="count" data-testid="count">
            {[...text].length}/{MAX_NOTE_LENGTH}
          </span>
          <select
            aria-label="Tone"
            value={tone}
            onChange={(event) => setTone(event.target.value as NoteTone)}
          >
            {TONES.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
          <button type="submit">Add note</button>
        </div>
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
      </form>

      <ul className="notes" aria-label="Notes">
        {notes.map((note) => (
          <li key={note.id} className="note" data-tone={note.tone}>
            {note.text}
          </li>
        ))}
      </ul>
      {notes.length === 0 ? <p className="empty">No notes for this thread yet.</p> : null}
    </main>
  );
}
