import { useState } from "react";
import { T, useGT } from "gt-react";
import { newMessageId } from "../lib/utils";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Textarea } from "../components/ui/textarea";
import { PlatformImport } from "./PlatformImport";
import { ResearchLibrary } from "./ResearchLibrary";
import type { StudioSource as Source } from "./manuscriptWorkflow";
import type { Area } from "./ResearchNavigation";
const subtle = "text-xs leading-relaxed text-muted-foreground";
export function readShelf(key: string): Source[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(data))
      return data.filter(
        (s): s is Source =>
          typeof s?.id === "string" && typeof s.title === "string" && typeof s.text === "string",
      );
  } catch {
    return [];
  }
  return [];
}

export function SourceShelf({
  visible,
  shelfKey,
  sources,
  setSources,
  included,
  setIncluded,
  setNotice,
  go,
}: {
  visible: boolean;
  shelfKey: string;
  sources: Source[];
  setSources: (next: Source[]) => void;
  included: string[];
  setIncluded: (ids: string[]) => void;
  setNotice: (text: string) => void;
  go: (area: Area) => void;
}) {
  const gt = useGT();
  const [title, setTitle] = useState("");
  const [excerpt, setExcerpt] = useState("");
  const [quote, setQuote] = useState("");
  function save(next: Source[]) {
    try {
      if (JSON.stringify(readShelf(shelfKey)) !== JSON.stringify(sources)) {
        setNotice(gt`The source list changed in another tab. Reopen this room.`);
        return false;
      }
      localStorage.setItem(shelfKey, JSON.stringify(next));
      setSources(next);
      setNotice("");
      return true;
    } catch {
      setNotice(gt`Browser storage unavailable or full. The change was not saved.`);
      return false;
    }
  }
  return (
    <div hidden={!visible} className="space-y-3">
      <div className="space-y-4 rounded-xl border p-5">
        <strong>
          <T>Source library</T>
        </strong>
        <p className={subtle}>
          <T>
            Check excerpts to include them in your next chat. Attach evidence to your manuscript
            separately.
          </T>
        </p>
        <PlatformImport
          save={(s) => {
            if (save([...sources, { ...s, id: newMessageId() }]))
              setNotice(gt`Record saved. Add it to the manuscript in the studio.`);
          }}
        />
        <ResearchLibrary
          scope={shelfKey}
          save={(s) => {
            if (sources.some((item) => item.title === s.title && item.text === s.text)) {
              setNotice(gt`Already saved.`);
              return;
            }
            if (save([...sources, { ...s, id: newMessageId() }]))
              setNotice(
                s.text
                  ? gt`Saved. Check the excerpt to share it.`
                  : gt`Reference saved without evidence.`,
              );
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
                  {s.title}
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
                          gt`Remove this excerpt from this browser? Sent chats keep their copies.`,
                        ) &&
                        save(sources.filter((x) => x.id !== s.id))
                      )
                        setIncluded(included.filter((id) => id !== s.id));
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
                if (
                  save([...sources, { id: newMessageId(), title: title.trim(), text: excerpt }])
                ) {
                  setTitle("");
                  setExcerpt("");
                }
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
