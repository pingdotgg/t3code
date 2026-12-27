import { useState } from "react";
import { T, useGT } from "gt-react";
import { newMessageId } from "../lib/utils";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Textarea } from "../components/ui/textarea";
import { PlatformImport } from "./PlatformImport";
import { ResearchLibrary } from "./ResearchLibrary";
import type { StudioSource as Source } from "./manuscriptWorkflow";
import type { Shelf } from "./studyData";
import type { Area } from "./ResearchNavigation";
const subtle = "text-xs leading-relaxed text-muted-foreground";
export function SourceShelf({
  visible,
  shelfKey,
  shelf,
  change,
  included,
  setIncluded,
  setNotice,
  go,
}: {
  visible: boolean;
  shelfKey: string;
  shelf: Shelf;
  change: (next: Shelf) => void;
  included: string[];
  setIncluded: (ids: string[]) => void;
  setNotice: (text: string) => void;
  go: (area: Area) => void;
}) {
  const gt = useGT();
  const [title, setTitle] = useState("");
  const [excerpt, setExcerpt] = useState("");
  const [quote, setQuote] = useState("");
  const sources = shelf.items;
  function add(source: Omit<Source, "id" | "ref">) {
    change({
      next: shelf.next + 1,
      items: [...sources, { ...source, id: newMessageId(), ref: shelf.next }],
    });
  }
  return (
    <div hidden={!visible} className="space-y-3">
      <div className="space-y-4 rounded-xl border p-5">
        <strong>
          <T>Source library</T>
        </strong>
        <p className={subtle}>
          <T>
            Tick a source to include it in your next chat. Each source keeps its number, so S3
            always means the same one.
          </T>
        </p>
        <ResearchLibrary
          scope={shelfKey}
          save={(s) => {
            if (sources.some((item) => item.title === s.title && item.text === s.text)) {
              setNotice(gt`Already saved.`);
              return;
            }
            add(s);
            setNotice(
              s.text
                ? gt`Saved. Check the excerpt to share it.`
                : gt`Reference saved without evidence.`,
            );
          }}
        />
        <PlatformImport
          save={(s) => {
            add(s);
            setNotice(gt`Record saved. Add it to the manuscript in the studio.`);
          }}
        />
        <div className="max-h-96 space-y-2 overflow-auto">
          {sources.map((s) => {
            const match = quote ? s.text.indexOf(quote) : -1;
            return (
              <div key={s.id} className="border-t pt-2">
                <label className="flex items-center gap-2 break-all">
                  <input
                    type="checkbox"
                    disabled={!s.text}
                    checked={included.includes(s.id)}
                    onChange={(e) =>
                      setIncluded(
                        e.target.checked
                          ? [...included, s.id]
                          : included.filter((id) => id !== s.id),
                      )
                    }
                  />
                  <span>
                    <span className="mr-1 text-muted-foreground">S{s.ref}</span> {s.title}
                  </span>
                </label>
                {quote && (
                  <div className={subtle}>
                    {match === -1 ? gt`No exact match` : gt`Exact match`}
                  </div>
                )}
                <details open={match >= 0}>
                  <summary className="cursor-pointer text-xs">
                    {s.text ? gt`Inspect excerpt` : gt`Reference only`}
                  </summary>
                  <p className="whitespace-pre-wrap break-words">
                    {match < 0 ? (
                      s.text
                    ) : (
                      <>
                        {s.text.slice(0, match)}
                        <mark>{quote}</mark>
                        {s.text.slice(match + quote.length)}
                      </>
                    )}
                  </p>
                  <Button
                    variant="ghost"
                    onClick={() => {
                      if (
                        window.confirm(
                          gt`Remove this source? Sent chats and your manuscript keep their copies.`,
                        )
                      ) {
                        change({ ...shelf, items: sources.filter((x) => x.id !== s.id) });
                        setIncluded(included.filter((id) => id !== s.id));
                      }
                    }}
                  >
                    <T>Remove</T>
                  </Button>
                </details>
              </div>
            );
          })}
        </div>
        {sources.length > 0 && (
          <Input
            aria-label={gt`Find exact quote`}
            placeholder={gt`Find exact quote`}
            value={quote}
            onChange={(e) => setQuote(e.target.value)}
          />
        )}
        <details>
          <summary className="cursor-pointer font-medium">
            <T>Add excerpt</T>
          </summary>
          <div className="mt-2 space-y-2">
            <Input
              aria-label={gt`Citation and page`}
              placeholder={gt`Citation and page`}
              maxLength={300}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
            <Textarea
              aria-label={gt`Source text`}
              placeholder={gt`Source text`}
              value={excerpt}
              rows={3}
              onChange={(e) => setExcerpt(e.target.value)}
            />
            <Button
              variant="outline"
              disabled={!title.trim() || !excerpt.trim()}
              onClick={() => {
                add({ title: title.trim(), text: excerpt });
                setTitle("");
                setExcerpt("");
              }}
            >
              <T>Save excerpt</T>
            </Button>
          </div>
        </details>
      </div>

      <div className="flex flex-wrap gap-2">
        <Button onClick={() => go("chat")}>
          <T>Back to chat</T> · {included.length} <T>selected</T>
        </Button>
        <Button variant="outline" onClick={() => go("studio")}>
          <T>Go to manuscript</T>
        </Button>
      </div>
    </div>
  );
}
