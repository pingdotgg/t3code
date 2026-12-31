import type { Section, SpecWorkspace } from "@t3tools/shared/sakuban";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { Button } from "~/components/ui/button";
import { isMacPlatform } from "~/lib/utils";

export interface SakubanSectionEditorProps {
  readonly section: Section;
  readonly workspace: SpecWorkspace;
  readonly saving?: boolean;
  readonly onSave: (title: string, body: string) => void | Promise<unknown>;
  readonly onCancel: () => void;
  readonly onDirtyChange?: (dirty: boolean) => void;
}

function activeWikilinkQuery(
  text: string,
  cursor: number,
): { start: number; query: string } | null {
  const before = text.slice(0, cursor);
  const open = before.lastIndexOf("[[");
  if (open === -1) return null;
  const fragment = before.slice(open + 2);
  if (fragment.includes("]]") || fragment.includes("\n")) return null;
  return { start: open, query: fragment };
}

export function SakubanSectionEditor({
  section,
  workspace,
  saving = false,
  onSave,
  onCancel,
  onDirtyChange,
}: SakubanSectionEditorProps) {
  const gt = useGT();
  const [title, setTitle] = useState(section.title);
  const [body, setBody] = useState(section.body);
  const [cursorPos, setCursorPos] = useState(0);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const titleRef = useRef<HTMLInputElement | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement | null>(null);

  const isDirty = title !== section.title || body !== section.body;
  const isMac = isMacPlatform(navigator.platform);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies the parent page when editor dirty state changes so navigation and Escape guards can protect unsaved edits
  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [isDirty, onDirtyChange]);

  const resizeBody = (el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.max(el.scrollHeight, 96)}px`;
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focus and size body editor on mount
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.max(el.scrollHeight, 96)}px`;
    el.focus();
  }, []);

  const wikilink = activeWikilinkQuery(body, cursorPos);
  const suggestions = wikilink
    ? workspace.sections
        .filter((candidate) => {
          if (candidate.ref === section.ref) return false;
          const q = wikilink.query.toLowerCase();
          return (
            q.length === 0 ||
            candidate.title.toLowerCase().includes(q) ||
            candidate.ref.toLowerCase().includes(q)
          );
        })
        .slice(0, 6)
    : [];

  const insertWikilink = (target: Section) => {
    if (!wikilink) return;
    const before = body.slice(0, wikilink.start);
    const after = body.slice(cursorPos);
    const link = `[[${target.ref}|${target.title}]]`;
    const next = `${before}${link}${after}`;
    const nextCursor = before.length + link.length;
    setBody(next);
    setCursorPos(nextCursor);
    setHighlightIdx(0);
    requestAnimationFrame(() => {
      const el = bodyRef.current;
      if (!el) return;
      resizeBody(el);
      el.focus();
      el.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const requestClose = () => {
    if (!isDirty) {
      onCancel();
      return;
    }
    if (confirmDiscard) {
      onCancel();
      return;
    }
    setConfirmDiscard(true);
  };

  const handleTitleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (saving) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void onSave(title, body);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      bodyRef.current?.focus();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      requestClose();
    }
  };

  const handleBodyKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (saving) return;
    if (suggestions.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setHighlightIdx((idx) => (idx + 1) % suggestions.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setHighlightIdx((idx) => (idx - 1 + suggestions.length) % suggestions.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const picked = suggestions[highlightIdx] ?? suggestions[0];
        if (picked) {
          event.preventDefault();
          insertWikilink(picked);
          return;
        }
      }
    }

    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void onSave(title, body);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      requestClose();
    }
  };

  return (
    <div
      className="flex flex-col gap-2 rounded-lg border border-primary/40 bg-card p-3 shadow-sm"
      onClick={(event) => event.stopPropagation()}
    >
      <input
        ref={titleRef}
        type="text"
        value={title}
        disabled={saving}
        onChange={(event) => {
          setTitle(event.target.value);
          setConfirmDiscard(false);
        }}
        onKeyDown={handleTitleKeyDown}
        placeholder={gt`Section title`}
        className="w-full bg-transparent text-sm font-semibold text-foreground outline-none placeholder:text-muted-foreground/60"
      />
      <div className="relative">
        <textarea
          ref={bodyRef}
          value={body}
          disabled={saving}
          onChange={(event) => {
            setBody(event.target.value);
            setCursorPos(event.target.selectionStart ?? event.target.value.length);
            setHighlightIdx(0);
            setConfirmDiscard(false);
            resizeBody(event.currentTarget);
          }}
          onSelect={(event) => {
            setCursorPos(event.currentTarget.selectionStart ?? 0);
          }}
          onKeyDown={handleBodyKeyDown}
          placeholder={gt`Write specification prose... Type [[ to link another section.`}
          rows={4}
          className="w-full resize-none bg-transparent font-mono text-xs leading-relaxed text-foreground/90 outline-none placeholder:text-muted-foreground/50"
        />
        {suggestions.length > 0 ? (
          <div className="absolute right-0 left-0 z-20 mt-1 max-h-48 overflow-y-auto rounded-md border border-border bg-popover p-1 shadow-md">
            {suggestions.map((candidate, index) => (
              <button
                key={candidate.ref}
                type="button"
                onMouseDown={(event) => {
                  event.preventDefault();
                  insertWikilink(candidate);
                }}
                className={`flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left text-xs ${
                  index === highlightIdx
                    ? "bg-accent text-accent-foreground"
                    : "text-foreground hover:bg-accent/60"
                }`}
              >
                <span className="truncate font-medium">{candidate.title}</span>
                <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                  {candidate.ref}
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">
        <span className="text-2xs text-muted-foreground">
          {confirmDiscard ? (
            <T>Unsaved changes. Press Esc again to discard.</T>
          ) : isMac ? (
            <T>⌘↵ save · Esc cancel</T>
          ) : (
            <T>Ctrl+↵ save · Esc cancel</T>
          )}
        </span>
        <div className="flex items-center gap-1.5">
          <Button size="xs" variant="ghost" onClick={requestClose} disabled={saving}>
            <T>Cancel</T>
          </Button>
          <Button
            size="xs"
            variant="default"
            onClick={() => void onSave(title, body)}
            disabled={saving}
          >
            {saving ? <T>Saving…</T> : <T>Save</T>}
          </Button>
        </div>
      </div>
    </div>
  );
}
