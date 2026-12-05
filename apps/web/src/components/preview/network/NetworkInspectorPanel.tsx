import { T, useGT } from "gt-react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useState, type ChangeEvent, type FormEvent } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Switch } from "../../ui/switch";
import type { NetworkRequestRecord, ResponseOverride } from "./networkState";

export interface OverrideDraft {
  readonly urlPattern: string;
  readonly body: string;
  readonly status: number;
  readonly contentType: string;
}

export interface NetworkInspectorPanelProps {
  readonly requests: ReadonlyArray<NetworkRequestRecord>;
  readonly overrides: ReadonlyArray<ResponseOverride>;
  readonly onAddOverride: (draft: OverrideDraft) => void;
  readonly onRemoveOverride: (id: string) => void;
  readonly onToggleOverride: (id: string) => void;
  readonly onClearRequests?: () => void;
  readonly disabled?: boolean;
}

function formatTiming(request: NetworkRequestRecord): string {
  if (request.error !== undefined) return request.error || "—";
  if (request.durationMs === null) return "—";
  return request.durationMs < 1000
    ? `${Math.round(request.durationMs)} ms`
    : `${(request.durationMs / 1000).toFixed(2)} s`;
}

function statusClass(status: number | null): string {
  if (status === null) return "text-muted-foreground";
  if (status >= 200 && status < 400) return "text-emerald-600 dark:text-emerald-400";
  if (status >= 400) return "text-destructive";
  return "text-muted-foreground";
}

/** Presentational only: the owning surface feeds it tab-scoped state and callbacks. */
export function NetworkInspectorPanel({
  requests,
  overrides,
  onAddOverride,
  onRemoveOverride,
  onToggleOverride,
  onClearRequests,
  disabled = false,
}: NetworkInspectorPanelProps) {
  const gt = useGT();
  const [urlPattern, setUrlPattern] = useState("");
  const [body, setBody] = useState("");
  const [status, setStatus] = useState("200");
  const [contentType, setContentType] = useState("application/json");

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const pattern = urlPattern.trim();
    if (pattern.length === 0 || body.length === 0 || disabled) return;
    const parsedStatus = Number.parseInt(status, 10);
    onAddOverride({
      urlPattern: pattern,
      body,
      status: Number.isFinite(parsedStatus) ? parsedStatus : 200,
      contentType: contentType.trim() || "text/plain",
    });
    setUrlPattern("");
    setBody("");
    setStatus("200");
    setContentType("application/json");
  };

  return (
    <section aria-label={gt`Network inspector`} className="flex h-full flex-col gap-4 overflow-y-auto p-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-medium">
          <T>Request log</T>
        </h2>
        {onClearRequests ? (
          <Button
            type="button"
            variant="ghost"
            size="compact"
            disabled={disabled || requests.length === 0}
            onClick={onClearRequests}
          >
            <T>Clear</T>
          </Button>
        ) : null}
      </div>

      {requests.length === 0 ? (
        <p className="text-muted-foreground">
          <T>No requests recorded for this tab yet.</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-1" aria-label={gt`Network requests`}>
          {requests.map((request) => (
            <li
              key={request.id}
              className="rounded-md border border-border/60 px-2 py-1.5 font-mono text-xs"
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-semibold uppercase text-muted-foreground">
                  {request.method}
                </span>
                <span className={cn("tabular-nums", statusClass(request.status))}>
                  {request.status === null ? (request.error ? "ERR" : "···") : request.status}
                </span>
              </div>
              <div className="break-all text-foreground" title={request.url}>
                {request.url}
              </div>
              <div className="mt-0.5 text-right tabular-nums text-muted-foreground">
                {formatTiming(request)}
              </div>
            </li>
          ))}
        </ul>
      )}

      <div className="border-t border-border pt-3">
        <h2 className="mb-2 font-medium">
          <T>Response overrides</T>
        </h2>
        {overrides.length === 0 ? (
          <p className="text-muted-foreground">
            <T>No overrides for this tab.</T>
          </p>
        ) : (
          <ul className="mb-3 flex flex-col gap-2" aria-label={gt`Response overrides`}>
            {overrides.map((override) => (
              <li
                key={override.id}
                className="flex items-start gap-2 rounded-md border border-border/60 px-2 py-1.5"
              >
                <Switch
                  size="sm"
                  checked={override.enabled}
                  disabled={disabled}
                  onCheckedChange={() => onToggleOverride(override.id)}
                  aria-label={gt`Enable override`}
                  title={override.urlPattern}
                />
                <div className="min-w-0 flex-1">
                  <div className="break-all font-mono text-xs" title={override.urlPattern}>
                    {override.urlPattern}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {override.status} · {override.contentType}
                  </div>
                  <div className="truncate font-mono text-xs text-muted-foreground" title={override.body}>
                    {override.body}
                  </div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-tiny"
                  disabled={disabled}
                  onClick={() => onRemoveOverride(override.id)}
                  aria-label={gt`Remove override`}
                  title={override.urlPattern}
                >
                  <Trash2Icon />
                </Button>
              </li>
            ))}
          </ul>
        )}

        <form onSubmit={submit} className="flex flex-col gap-2">
          <Input
            nativeInput
            size="sm"
            font="mono"
            type="text"
            required
            disabled={disabled}
            value={urlPattern}
            placeholder={gt`URL or glob, e.g. https://example.test/api/*`}
            aria-label={gt`Override URL pattern`}
            onChange={(event: ChangeEvent<HTMLInputElement>) => setUrlPattern(event.target.value)}
          />
          <div className="flex gap-2">
            <Input
              nativeInput
              size="sm"
              type="number"
              min={100}
              max={599}
              disabled={disabled}
              value={status}
              aria-label={gt`Override status code`}
              onChange={(event: ChangeEvent<HTMLInputElement>) => setStatus(event.target.value)}
            />
            <Input
              nativeInput
              size="sm"
              disabled={disabled}
              value={contentType}
              aria-label={gt`Override content type`}
              onChange={(event: ChangeEvent<HTMLInputElement>) => setContentType(event.target.value)}
            />
          </div>
          <textarea
            required
            disabled={disabled}
            value={body}
            rows={3}
            placeholder={gt`Response body`}
            aria-label={gt`Override response body`}
            className="w-full resize-y rounded-lg border border-input bg-background p-2 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onChange={(event) => setBody(event.target.value)}
          />
          <Button type="submit" size="compact" disabled={disabled}>
            <PlusIcon />
            <T>Add override</T>
          </Button>
        </form>
      </div>
    </section>
  );
}
