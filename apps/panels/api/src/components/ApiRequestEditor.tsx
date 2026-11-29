import { Plus, Wand2, X } from "lucide-react";
import { useState } from "react";

import { ApiTabs } from "@/components/ApiTabs";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { cn, newRowId } from "@/lib/utils";
import type { ApiRequestDraft, AuthConfig, AuthType, BodyMode, KeyValueRow } from "@/types";

type EditorTab = "params" | "headers" | "body" | "auth";

const fieldClass =
  "min-w-0 flex-1 bg-transparent py-2 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/65";

function KeyValueRows({
  rows,
  onChange,
  noun,
}: {
  rows: readonly KeyValueRow[];
  onChange: (rows: readonly KeyValueRow[]) => void;
  noun: string;
}) {
  const Noun = noun.charAt(0).toUpperCase() + noun.slice(1);
  const update = (id: string, patch: Partial<KeyValueRow>) =>
    onChange(rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));

  return (
    <div className="flex flex-col">
      {rows.map((row) => (
        <div
          key={row.id}
          className="group flex items-center gap-3 border-b border-shell-divider px-3 transition-colors hover:bg-foreground/[0.03]"
        >
          <Checkbox
            checked={row.enabled}
            onCheckedChange={(checked) => update(row.id, { enabled: checked })}
            aria-label={row.enabled ? `Disable ${noun}` : `Enable ${noun}`}
          />
          <input
            value={row.name}
            onChange={(event) => update(row.id, { name: event.target.value })}
            placeholder={Noun}
            aria-label={`${Noun} name`}
            spellCheck={false}
            className={cn(fieldClass, !row.enabled && "opacity-50")}
          />
          <input
            value={row.value}
            onChange={(event) => update(row.id, { value: event.target.value })}
            placeholder="Value"
            aria-label={`${Noun} value`}
            spellCheck={false}
            className={cn(fieldClass, !row.enabled && "opacity-50")}
          />
          <span className="opacity-0 transition-opacity group-hover:opacity-100 has-[:focus-visible]:opacity-100">
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`Remove ${noun}`}
              onClick={() => onChange(rows.filter((candidate) => candidate.id !== row.id))}
            >
              <X />
            </Button>
          </span>
        </div>
      ))}
      <div className="px-2 pt-1.5 pb-1">
        <Button
          variant="ghost"
          size="xs"
          onClick={() =>
            onChange([...rows, { id: newRowId(), name: "", value: "", enabled: true }])
          }
        >
          <Plus />
          Add {noun}
        </Button>
      </div>
    </div>
  );
}

const BODY_MODES: ReadonlyArray<{ readonly id: BodyMode; readonly label: string }> = [
  { id: "none", label: "None" },
  { id: "json", label: "JSON" },
  { id: "raw", label: "Raw" },
  { id: "form", label: "Form" },
];

const AUTH_TYPES: ReadonlyArray<{ readonly id: AuthType; readonly label: string }> = [
  { id: "none", label: "None" },
  { id: "bearer", label: "Bearer Token" },
  { id: "basic", label: "Basic Auth" },
  { id: "apikey", label: "API Key" },
];

function AuthEditor({
  auth,
  onChange,
}: {
  auth: AuthConfig;
  onChange: (auth: AuthConfig) => void;
}) {
  const patch = (next: Partial<AuthConfig>) => onChange({ ...auth, ...next });

  return (
    <div className="flex flex-col gap-3 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {AUTH_TYPES.map((option) => (
          <button
            key={option.id}
            type="button"
            onClick={() => patch({ type: option.id })}
            className={cn(
              "cursor-pointer rounded-[var(--control-radius)] px-2.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
              auth.type === option.id
                ? "bg-secondary text-foreground"
                : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
            )}
          >
            {option.label}
          </button>
        ))}
      </div>

      {auth.type === "none" ? (
        <p className="text-muted-foreground text-ui">
          This request does not inject an automatic authorization header.
        </p>
      ) : auth.type === "bearer" ? (
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Token</span>
          <input
            value={auth.token}
            onChange={(event) => patch({ token: event.target.value })}
            placeholder="Paste bearer token…"
            spellCheck={false}
            className="h-8 rounded-[var(--control-radius)] border border-border bg-shell-field px-2.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/65 focus:border-ring"
          />
        </label>
      ) : auth.type === "basic" ? (
        <div className="grid grid-cols-2 gap-2.5">
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Username</span>
            <input
              value={auth.username}
              onChange={(event) => patch({ username: event.target.value })}
              placeholder="Username"
              spellCheck={false}
              className="h-8 rounded-[var(--control-radius)] border border-border bg-shell-field px-2.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/65 focus:border-ring"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Password</span>
            <input
              type="password"
              value={auth.password}
              onChange={(event) => patch({ password: event.target.value })}
              placeholder="Password"
              spellCheck={false}
              className="h-8 rounded-[var(--control-radius)] border border-border bg-shell-field px-2.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/65 focus:border-ring"
            />
          </label>
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          <div className="grid grid-cols-2 gap-2.5">
            <label className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">Key</span>
              <input
                value={auth.apiKeyName}
                onChange={(event) => patch({ apiKeyName: event.target.value })}
                placeholder="X-API-Key"
                spellCheck={false}
                className="h-8 rounded-[var(--control-radius)] border border-border bg-shell-field px-2.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/65 focus:border-ring"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">Value</span>
              <input
                value={auth.apiKeyValue}
                onChange={(event) => patch({ apiKeyValue: event.target.value })}
                placeholder="Key value"
                spellCheck={false}
                className="h-8 rounded-[var(--control-radius)] border border-border bg-shell-field px-2.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/65 focus:border-ring"
              />
            </label>
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>Add to:</span>
            {(["header", "query"] as const).map((place) => (
              <button
                key={place}
                type="button"
                onClick={() => patch({ apiKeyIn: place })}
                className={cn(
                  "cursor-pointer rounded-[var(--control-radius)] px-2 py-0.5 font-medium transition-colors",
                  auth.apiKeyIn === place
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {place === "header" ? "Header" : "Query Param"}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function ApiRequestEditor({
  request,
  onChange,
  onParamsChange,
}: {
  request: ApiRequestDraft;
  onChange: (patch: Partial<ApiRequestDraft>) => void;
  onParamsChange: (params: readonly KeyValueRow[]) => void;
}) {
  const [tab, setTab] = useState<EditorTab>("params");
  const enabledParams = request.params.filter((row) => row.enabled && row.name.trim()).length;
  const enabledHeaders = request.headers.filter((row) => row.enabled && row.name.trim()).length;
  const bodyless = request.method === "GET" || request.method === "HEAD";
  const hasBody = !bodyless && request.bodyMode !== "none" && request.body.trim() !== "";
  const hasAuth = request.auth.type !== "none";

  const formatJson = () => {
    try {
      const formatted = JSON.stringify(JSON.parse(request.body), null, 2);
      onChange({ body: formatted });
    } catch {
      // Leave invalid JSON untouched.
    }
  };

  return (
    <div className="flex max-h-[46%] min-h-[140px] shrink-0 flex-col border-b border-shell-divider">
      <ApiTabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "params", label: "Params", count: enabledParams },
          { id: "headers", label: "Headers", count: enabledHeaders },
          { id: "body", label: "Body", dot: hasBody },
          { id: "auth", label: "Auth", dot: hasAuth },
        ]}
        trailing={
          tab === "body" && !bodyless && request.bodyMode === "json" && request.body.trim() ? (
            <Button variant="ghost" size="xs" onClick={formatJson}>
              <Wand2 />
              Prettify
            </Button>
          ) : null
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto pb-1.5">
        {tab === "params" ? (
          <KeyValueRows rows={request.params} onChange={onParamsChange} noun="param" />
        ) : tab === "headers" ? (
          <KeyValueRows
            rows={request.headers}
            onChange={(headers) => onChange({ headers })}
            noun="header"
          />
        ) : tab === "auth" ? (
          <AuthEditor auth={request.auth} onChange={(auth) => onChange({ auth })} />
        ) : bodyless ? (
          <p className="px-3 py-3 text-muted-foreground text-ui">
            {request.method} requests send no body.
          </p>
        ) : (
          <div className="flex h-full flex-col">
            <div className="flex items-center gap-1.5 border-b border-shell-divider px-3 py-1.5">
              {BODY_MODES.map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  onClick={() => onChange({ bodyMode: mode.id })}
                  className={cn(
                    "cursor-pointer rounded-[var(--control-radius)] px-2 py-0.5 text-xs font-medium transition-colors",
                    request.bodyMode === mode.id
                      ? "bg-secondary text-foreground"
                      : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
                  )}
                >
                  {mode.label}
                </button>
              ))}
            </div>
            {request.bodyMode === "none" ? (
              <p className="px-3 py-3 text-muted-foreground text-ui">No request body.</p>
            ) : (
              <textarea
                value={request.body}
                onChange={(event) => onChange({ body: event.target.value })}
                placeholder={
                  request.bodyMode === "json"
                    ? '{\n  "name": "value"\n}'
                    : request.bodyMode === "form"
                      ? "key=value&other=value"
                      : "Raw request payload…"
                }
                aria-label="Request body"
                spellCheck={false}
                className="block min-h-[110px] w-full flex-1 resize-none bg-code-background/50 px-3 py-2.5 font-mono text-xs leading-5 text-foreground outline-none placeholder:text-muted-foreground/60"
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}
