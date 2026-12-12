import { registerCardDisclosure } from "~/lib/cardRegions";
import { DraftBulkUndo } from "./DraftBulkUndo";
import { Fragment, useRef, useState } from "react";
import { CheckIcon, CopyIcon, XIcon } from "lucide-react";
import { Toggle } from "../ui/toggle";
import { Button } from "../ui/button";
import { T, useGT } from "gt-react";
import { SHOW_UI_DRAFT_MAX_LENGTH } from "@t3tools/contracts";

type Change = { before: string; after: string };
export function DraftDocument({
  undoKey,
  title,
  body,
  revision,
  changes = [],
  reviewed = [],
  editable,
  onSave,
  onCopy,
  copied = false,
}: {
  undoKey?: string;
  title: string;
  body: string;
  revision: number;
  changes?: ReadonlyArray<Change>;
  reviewed?: ReadonlyArray<number>;
  editable: boolean;
  onSave: (body: string, revision: number, reviewed: ReadonlyArray<number>) => Promise<void>;
  onCopy: (text: string) => void;
  copied?: boolean;
}) {
  const gt = useGT();
  const [local, setLocal] = useState<{ text: string; revision: number } | null>(null);
  const [saving, setSaving] = useState(false),
    [error, setError] = useState<{ body: string; done: ReadonlyArray<number> } | null>(null);
  const [slowSave, setSlowSave] = useState(false);
  const [cursor, setCursor] = useState<number | null>(null);
  const lock = useRef(false);
  const text = editable ? (local?.text ?? body) : body;
  const dirty = local !== null && local.text !== body;
  const conflict = dirty && local.revision !== revision;
  const pending = changes
    .flatMap((change, index) => {
      const start = body.indexOf(change.before);
      return !reviewed.includes(index) &&
        change.before &&
        start >= 0 &&
        start === body.lastIndexOf(change.before)
        ? [{ ...change, index, start, end: start + change.before.length }]
        : [];
    })
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const [review, setReview] = useState(true);
  const showing = editable && review && pending.length > 0 && !dirty && cursor === null;
  const overlaps = pending.some((change, i) => i > 0 && change.start < pending[i - 1]!.end);
  const acceptLabel = gt`Accept`;
  const rejectLabel = gt`Reject`;
  async function save(next: string, done: ReadonlyArray<number>) {
    if (!editable || lock.current || conflict) return;
    lock.current = true;
    setSaving(true);
    const timer = setTimeout(() => setSlowSave(true), 600);
    setError(null);
    try {
      await onSave(next, local?.revision ?? revision, done);
      setLocal(null);
    } catch {
      setError({ body: next, done });
    }
    clearTimeout(timer);
    setSlowSave(false);
    lock.current = false;
    setSaving(false);
  }
  const typography =
    "block w-full whitespace-pre-wrap wrap-anywhere text-base leading-7 text-foreground";
  return (
    <article
      data-card-disclosure=""
      ref={registerCardDisclosure((region) => {
        if (!editable || dirty || saving || cursor !== null || !pending.length) return false;
        const wantsReview =
          region === "review" ||
          pending.some(
            ({ index }) =>
              region === `suggestion:${index}:before` || region === `suggestion:${index}:after`,
          );
        if ((!wantsReview && region !== "body") || review === wantsReview) return false;
        setReview(wantsReview);
        return true;
      })}
      aria-label={title}
      className="min-w-0 overflow-hidden rounded-xl border border-border/60 bg-card"
    >
      <header className="flex items-center justify-between gap-3 border-b border-border/50 px-5 py-3">
        <h3 data-citation-region="title" className="truncate text-base font-semibold">
          {title}
        </h3>
        <div className="flex items-center gap-2">
          {editable && pending.length > 0 && (
            <Toggle
              size="xs"
              variant="outline"
              pressed={review}
              disabled={saving || dirty}
              onPressedChange={setReview}
            >
              <T>Review suggestions</T>
              <span aria-hidden="true">{pending.length}</span>
            </Toggle>
          )}
          <span role="status" className="text-xs text-muted-foreground">
            {slowSave ? <T>Saving…</T> : dirty && !saving ? <T>Unsaved</T> : null}
          </span>
          <Button
            variant="ghost-muted"
            size="sm"
            onClick={() => onCopy(text)}
            aria-label={gt`Copy draft`}
          >
            {copied ? <CheckIcon /> : <CopyIcon />}
          </Button>
        </div>
      </header>
      {editable && changes.length > 1 && (
        <div className="flex min-h-8 flex-wrap items-center justify-end gap-1 px-5 pt-1 sm:min-h-7">
          {showing && pending.length > 1 ? (
            <>
              <Button
                size="xs"
                variant="outline"
                disabled={saving || overlaps}
                onClick={() => {
                  const next = pending.reduceRight(
                    (result, change) =>
                      result.slice(0, change.start) + change.after + result.slice(change.end),
                    body,
                  );
                  void save(next, [...reviewed, ...pending.map((change) => change.index)]);
                }}
              >
                <CheckIcon />
                <T>Accept all</T>
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={saving}
                onClick={() =>
                  void save(body, [...reviewed, ...pending.map((change) => change.index)])
                }
              >
                <XIcon />
                <T>Reject all</T>
              </Button>
            </>
          ) : undoKey ? (
            <DraftBulkUndo owner={undoKey} />
          ) : null}
        </div>
      )}
      <div className="mx-auto max-w-prose px-6 py-6 sm:px-8">
        {showing ? (
          <div data-citation-region="review" className={typography}>
            {pending.map((change, i) => {
              const previousEnd = Math.max(0, ...pending.slice(0, i).map((other) => other.end));
              return (
                <Fragment key={change.index}>
                  {body.slice(previousEnd, change.start)}
                  <span role="group" aria-label={`${change.before} → ${change.after}`}>
                    <del
                      data-citation-region={`suggestion:${change.index}:before`}
                      className="bg-diff-deletion/15 text-diff-deletion-foreground"
                    >
                      {change.before}
                    </del>
                    <ins
                      data-citation-region={`suggestion:${change.index}:after`}
                      className="bg-diff-addition/15 text-diff-addition-foreground"
                    >
                      {change.after}
                    </ins>
                    <span className="mx-0.5 inline-flex select-none items-center rounded-full border border-border/60 align-middle">
                      <Button
                        size="icon-xs-pill"
                        variant="ghost-muted"
                        aria-label={acceptLabel}
                        title={acceptLabel}
                        disabled={saving}
                        onClick={() =>
                          void save(
                            body.slice(0, change.start) + change.after + body.slice(change.end),
                            [...reviewed, change.index],
                          )
                        }
                      >
                        <CheckIcon />
                      </Button>
                      <Button
                        size="icon-xs-pill"
                        variant="ghost-muted"
                        aria-label={rejectLabel}
                        title={rejectLabel}
                        disabled={saving}
                        onClick={() => void save(body, [...reviewed, change.index])}
                      >
                        <XIcon />
                      </Button>
                    </span>
                  </span>
                </Fragment>
              );
            })}
            {body.slice(Math.max(...pending.map((change) => change.end)))}
          </div>
        ) : editable && cursor !== null ? (
          <textarea
            ref={(node) => {
              if (node && document.activeElement !== node) {
                node.focus();
                node.setSelectionRange(cursor, cursor);
              }
            }}
            aria-label={title}
            className={`${typography} resize-none border-0 bg-transparent p-0 focus-visible:-outline-offset-1`}
            style={{ fieldSizing: "content" }}
            rows={1}
            readOnly={saving}
            maxLength={SHOW_UI_DRAFT_MAX_LENGTH}
            value={text}
            onChange={(e) => {
              setLocal({ text: e.target.value, revision: local?.revision ?? revision });
              setError(null);
            }}
            onBlur={() => {
              setCursor(null);
              if (dirty && !conflict) void save(text, reviewed);
            }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "s") {
                e.preventDefault();
                if (dirty) void save(text, reviewed);
              }
            }}
          />
        ) : (
          <p
            data-citation-region="body"
            className={`${typography} min-h-7 ${editable ? "cursor-text" : ""}`}
            tabIndex={editable ? 0 : undefined}
            onKeyDown={(e) => {
              if (editable && (e.key === "Enter" || e.key === "F2")) {
                e.preventDefault();
                setCursor(text.length);
              }
            }}
            onClick={(e) => {
              const selection = e.currentTarget.ownerDocument.getSelection();
              if (!editable || saving || selection?.isCollapsed === false) return;
              setCursor(
                selection?.anchorNode === e.currentTarget.firstChild
                  ? selection.anchorOffset
                  : text.length,
              );
            }}
          >
            {text}
          </p>
        )}
        {conflict || error ? (
          <div role="alert" className="mt-3 text-sm text-destructive">
            {conflict ? (
              <T>This draft changed elsewhere. Copy your edits before reopening it.</T>
            ) : (
              <T>Could not save the draft. Try again.</T>
            )}{" "}
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                conflict ? setLocal(null) : error && void save(error.body, error.done)
              }
            >
              {conflict ? <T>Reopen</T> : <T>Retry</T>}
            </Button>
          </div>
        ) : null}
      </div>
    </article>
  );
}
