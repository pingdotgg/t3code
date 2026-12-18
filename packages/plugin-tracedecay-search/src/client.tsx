import { PLUGIN_OPERATION_MAX_DEADLINE_MS } from "@t3tools/contracts";
import { useFeatureClient, type FeatureScope } from "@t3tools/plugin-api/feature-client";
import { ComposerParts, useComposerController, type UiPlugin } from "@t3tools/plugin-api/ui";
import { useEffect, useRef, useState } from "react";

import { identity, maxQueryLength, search, type SearchResult } from "./operation.ts";
import styles from "./search.module.css";

function SearchDialog({ scope }: { readonly scope: FeatureScope }) {
  const client = useFeatureClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [text, setText] = useState("");
  const [result, setResult] = useState<SearchResult | "busy" | "unavailable" | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The worker belongs to this mounted thread and session.
  useEffect(() => () => pending.current?.abort(), []);

  function closeDialog() {
    pending.current?.abort();
    pending.current = null;
    setResult(null);
    dialog.current?.close();
  }

  async function submit() {
    const query = text.trim();
    if (!query || pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setResult("busy");
    try {
      const reply = await client.invoke(identity, search, query, {
        scope,
        deadlineMs: PLUGIN_OPERATION_MAX_DEADLINE_MS,
        signal: request.signal,
      });
      if (!request.signal.aborted) setResult(reply.ok ? reply.value : "unavailable");
    } catch {
      if (!request.signal.aborted) setResult("unavailable");
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }

  return (
    <>
      <ComposerParts.ActionButton
        onClick={() => {
          dialog.current?.showModal();
          input.current?.focus();
        }}
      >
        Find symbol
      </ComposerParts.ActionButton>
      <dialog
        ref={dialog}
        className={styles.dialog}
        aria-label="TraceDecay symbol search"
        onCancel={closeDialog}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            closeDialog();
          }
        }}
      >
        <div className={styles.row}>
          <strong>TraceDecay symbol search</strong>
          <ComposerParts.ActionButton onClick={closeDialog}>Close</ComposerParts.ActionButton>
        </div>
        <div className={styles.row}>
          <input
            ref={input}
            form=""
            type="search"
            aria-label="Symbol name"
            placeholder="Symbol name"
            maxLength={maxQueryLength}
            value={text}
            readOnly={result === "busy"}
            onChange={(event) => {
              setText(event.currentTarget.value);
              setResult(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void submit();
              }
            }}
          />
          <ComposerParts.ActionButton
            disabled={!text.trim() || result === "busy"}
            onClick={() => void submit()}
          >
            Search
          </ComposerParts.ActionButton>
        </div>
        <div role="status" className={styles.status}>
          {result === null && "Search a sample of Git-listed files in this thread’s checkout."}
          {result === "busy" && "Searching this checkout…"}
          {result === "unavailable" && "Symbol search is unavailable for this checkout."}
          {result && typeof result === "object" && (
            <>
              {result.symbols.length === 0 && "No matches. "}
              Searched {result.filesIndexed} sampled {result.filesIndexed === 1 ? "file" : "files"}.
              {result.resultLimitReached && " Showing the top matches."}
            </>
          )}
        </div>
        {result && typeof result === "object" && result.symbols.length > 0 && (
          <ol>
            {result.symbols.map((symbol) => (
              <li key={JSON.stringify(symbol)}>
                <strong>{symbol.name}</strong> <span>{symbol.kind}</span>
                <code>
                  {symbol.path}:{symbol.startLine}
                </code>
              </li>
            ))}
          </ol>
        )}
      </dialog>
    </>
  );
}

function SymbolSearch() {
  const {
    snapshot: { environmentId, projectId, threadId },
  } = useComposerController();
  const client = useFeatureClient();
  const scope = projectId && threadId ? { environmentId, projectId, threadId } : null;
  if (!scope || !client.availability(identity, search, scope).available) {
    return (
      <ComposerParts.ActionButton disabled onClick={() => {}}>
        Symbol search unavailable
      </ComposerParts.ActionButton>
    );
  }
  return <SearchDialog scope={scope} />;
}

export const uiPlugin = {
  ...identity,
  target: "web",
  contributions: [{ localId: "symbols", kind: "toolbar", Component: SymbolSearch }],
} satisfies UiPlugin;
