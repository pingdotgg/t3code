import { T, useGT } from "gt-react";
import { BotIcon, FileTextIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";

export interface SakubanEmptySpecCardProps {
  readonly specDir?: string | null;
  readonly saving?: boolean;
  readonly canWrite?: boolean;
  readonly onCreateFirstChapter: (title: string, body: string) => void | Promise<unknown>;
  readonly onDraftFromCodebase?: () => void;
}

function previewSlug(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug.length > 0 ? slug : "overview";
}

export function SakubanEmptySpecCard({
  specDir,
  saving = false,
  canWrite = true,
  onCreateFirstChapter,
  onDraftFromCodebase,
}: SakubanEmptySpecCardProps) {
  const gt = useGT();
  const [title, setTitle] = useState("Overview");
  const [body, setBody] = useState("");

  const dirLabel = specDir ? specDir.replace(/\/+$/, "") : "spec";
  const filenamePreview = `${dirLabel}/01-${previewSlug(title)}.md`;

  const handleSubmit = () => {
    void onCreateFirstChapter(title.trim() || "Overview", body);
  };

  return (
    <div className="flex h-full items-center justify-center p-6">
      <div className="flex w-full max-w-lg flex-col gap-4 rounded-xl border border-border bg-card p-6 shadow-sm">
        <div className="flex items-start gap-3">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40 text-muted-foreground">
            <FileTextIcon className="size-4" />
          </div>
          <div className="flex min-w-0 flex-col gap-0.5">
            <h2 className="text-sm font-semibold text-foreground">
              <T>Start your project spec</T>
            </h2>
            <p className="text-xs text-muted-foreground">
              <T>
                Write your first chapter to organize sections, compile context, and launch agent
                runs.
              </T>
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="sakuban-first-title" className="text-xs font-medium text-foreground">
              <T>Chapter title</T>
            </label>
            <span dir="ltr" className="truncate font-mono text-2xs text-muted-foreground">
              {filenamePreview}
            </span>
          </div>
          <input
            id="sakuban-first-title"
            type="text"
            value={title}
            disabled={saving || !canWrite}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={gt`Overview`}
            className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground outline-none focus:border-ring focus:ring-2 focus:ring-ring/20 focus:ring-inset"
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="sakuban-first-body" className="text-xs font-medium text-foreground">
            <T>Opening notes (optional)</T>
          </label>
          <textarea
            id="sakuban-first-body"
            value={body}
            disabled={saving || !canWrite}
            onChange={(event) => setBody(event.target.value)}
            placeholder={gt`Goals, constraints, or architecture summary…`}
            rows={4}
            className="w-full resize-none rounded-md border border-input bg-background px-3 py-2 font-mono text-xs leading-relaxed text-foreground outline-none focus:border-ring focus:ring-2 focus:ring-ring/20 focus:ring-inset"
          />
        </div>

        {!canWrite ? (
          <p className="text-xs text-muted-foreground">
            <T>Read-only access: you cannot create spec files on this environment.</T>
          </p>
        ) : null}

        <div className="flex items-center justify-between gap-2 pt-1">
          {onDraftFromCodebase ? (
            <Button size="sm" variant="outline" onClick={onDraftFromCodebase} disabled={saving}>
              <BotIcon />
              <T>Draft from codebase</T>
            </Button>
          ) : (
            <span />
          )}
          <Button size="sm" variant="default" onClick={handleSubmit} disabled={saving || !canWrite}>
            {saving ? <T>Creating…</T> : <T>Create first chapter</T>}
          </Button>
        </div>
      </div>
    </div>
  );
}
