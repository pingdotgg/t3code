import type * as React from "react";

import { Checkbox, IconButton, SectionTabs, TextButton } from "@/components/chrome";
import { Icon } from "@/components/Icon";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu";
import { Tooltip } from "@/components/ui/tooltip";
import { formatRequestBody } from "@/lib/jsonFormat";
import { cn, newRowId } from "@/lib/utils";
import type { ApiRequestDraft, AuthConfig, AuthType, BodyMode, KeyValueRow } from "@/types";

export type EditorTab = "headers" | "body" | "params" | "auth";

const BODY_PLACEHOLDER = '{\n  "name": "value"\n}';

const BODY_MODES: ReadonlyArray<{ readonly id: BodyMode; readonly label: string }> = [
  { id: "json", label: "JSON" },
  { id: "raw", label: "Raw" },
  { id: "form", label: "Form" },
  { id: "none", label: "None" },
];

const AUTH_TYPES: ReadonlyArray<{ readonly id: AuthType; readonly label: string }> = [
  { id: "none", label: "No auth" },
  { id: "bearer", label: "Bearer token" },
  { id: "basic", label: "Basic auth" },
  { id: "apikey", label: "API key" },
];

const rowFieldClass =
  "h-9 min-w-0 flex-1 bg-transparent px-[10px] font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground";

/** The native header rows: checkbox, name, value, a remove button on hover. */
function KeyValueRows({
  rows,
  onChange,
  noun,
}: {
  rows: readonly KeyValueRow[];
  onChange: (rows: readonly KeyValueRow[]) => void;
  noun: "header" | "param";
}) {
  const Noun = noun === "header" ? "Header" : "Param";
  const update = (id: string, patch: Partial<KeyValueRow>) =>
    onChange(rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));

  return (
    <div className="flex flex-col">
      {rows.map((row) => {
        const fieldClass = cn(rowFieldClass, !row.enabled && "text-muted-foreground line-through");
        return (
          <div
            key={row.id}
            className="group flex w-full items-center gap-3 border-b border-shell-divider ps-4 pe-[11.5px] hover:bg-foreground/4"
          >
            <Checkbox
              checked={row.enabled}
              onToggle={() => update(row.id, { enabled: !row.enabled })}
              label={row.enabled ? `Disable ${noun}` : `Enable ${noun}`}
            />
            <input
              value={row.name}
              onChange={(event) => update(row.id, { name: event.target.value })}
              placeholder={Noun}
              aria-label={`${Noun} name`}
              spellCheck={false}
              autoComplete="off"
              className={fieldClass}
            />
            <input
              value={row.value}
              onChange={(event) => update(row.id, { value: event.target.value })}
              placeholder="Value"
              aria-label={`${Noun} value`}
              spellCheck={false}
              autoComplete="off"
              className={fieldClass}
            />
            <Tooltip
              label={`Remove ${noun}`}
              render={
                <IconButton
                  icon="close"
                  label={`Remove ${noun}`}
                  className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                  onClick={() => onChange(rows.filter((candidate) => candidate.id !== row.id))}
                />
              }
            />
          </div>
        );
      })}
      <div className="ps-2.5 pt-1.5">
        <TextButton
          icon="add"
          onClick={() =>
            onChange([...rows, { id: newRowId(), name: "", value: "", enabled: true }])
          }
        >
          Add {noun}
        </TextButton>
      </div>
    </div>
  );
}

const authFieldClass =
  "h-8 w-full min-w-0 rounded-full border border-shell-divider-header bg-shell-field px-3 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground hover:bg-shell-control focus:border-ring";

function AuthField({
  label,
  ...props
}: React.InputHTMLAttributes<HTMLInputElement> & { label: string }) {
  return (
    <label className="flex min-w-0 flex-1 flex-col gap-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <input spellCheck={false} autoComplete="off" className={authFieldClass} {...props} />
    </label>
  );
}

function AuthEditor({
  auth,
  onChange,
}: {
  auth: AuthConfig;
  onChange: (auth: AuthConfig) => void;
}) {
  const patch = (next: Partial<AuthConfig>) => onChange({ ...auth, ...next });
  return (
    <div className="flex flex-col gap-3 px-4 py-3">
      {auth.type === "none" ? (
        <p className="text-ui text-muted-foreground">
          The request sends no Authorization header of its own.
        </p>
      ) : auth.type === "bearer" ? (
        <AuthField
          label="Token"
          value={auth.token}
          onChange={(event) => patch({ token: event.target.value })}
          placeholder="Bearer token"
        />
      ) : auth.type === "basic" ? (
        <div className="flex flex-wrap gap-3">
          <AuthField
            label="Username"
            value={auth.username}
            onChange={(event) => patch({ username: event.target.value })}
          />
          <AuthField
            label="Password"
            type="password"
            value={auth.password}
            onChange={(event) => patch({ password: event.target.value })}
          />
        </div>
      ) : (
        <div className="flex flex-wrap gap-3">
          <AuthField
            label="Key"
            value={auth.apiKeyName}
            onChange={(event) => patch({ apiKeyName: event.target.value })}
            placeholder="X-API-Key"
          />
          <AuthField
            label="Value"
            value={auth.apiKeyValue}
            onChange={(event) => patch({ apiKeyValue: event.target.value })}
          />
        </div>
      )}
    </div>
  );
}

/** A trailing `text_button` that opens a radio menu, for the Body and Auth options. */
function OptionMenu<T extends string>({
  label,
  value,
  options,
  onChange,
  children,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ readonly id: T; readonly label: string }>;
  onChange: (value: T) => void;
  children?: React.ReactNode;
}) {
  const current = options.find((option) => option.id === value)?.label ?? value;
  return (
    <Menu>
      <MenuTrigger render={<TextButton aria-label={label} />}>
        {current}
        <Icon name="chevron-down" size={11} className="text-muted-foreground" />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuRadioGroup value={value} onValueChange={(next) => onChange(next as T)}>
          {options.map((option) => (
            <MenuRadioItem key={option.id} value={option.id}>
              {option.label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        {children}
      </MenuPopup>
    </Menu>
  );
}

export function ApiRequestEditor({
  request,
  onChange,
  onParamsChange,
  tab,
  setTab,
}: {
  request: ApiRequestDraft;
  tab: EditorTab;
  setTab: (tab: EditorTab) => void;
  onChange: (patch: Partial<ApiRequestDraft>) => void;
  onParamsChange: (params: readonly KeyValueRow[]) => void;
}) {
  const activeCount = (rows: readonly KeyValueRow[]) =>
    rows.filter((row) => row.enabled && row.name.trim() !== "").length;
  const bodyless = request.method === "GET" || request.method === "HEAD";

  const formatJson = () => {
    const formatted = formatRequestBody(request.body);
    if (formatted !== request.body) onChange({ body: formatted });
  };

  const trailing =
    tab === "body" && !bodyless ? (
      <OptionMenu
        label="Body format"
        value={request.bodyMode}
        options={BODY_MODES}
        onChange={(bodyMode) => onChange({ bodyMode })}
      >
        {request.bodyMode === "json" ? (
          <>
            <MenuSeparator />
            <MenuItem disabled={request.body.trim() === ""} onClick={formatJson}>
              Format JSON
            </MenuItem>
          </>
        ) : null}
      </OptionMenu>
    ) : tab === "auth" ? (
      <OptionMenu
        label="Auth type"
        value={request.auth.type}
        options={AUTH_TYPES}
        onChange={(type) => onChange({ auth: { ...request.auth, type } })}
      >
        {request.auth.type === "apikey" ? (
          <>
            <MenuSeparator />
            <MenuRadioGroup
              value={request.auth.apiKeyIn}
              onValueChange={(apiKeyIn) =>
                onChange({ auth: { ...request.auth, apiKeyIn: apiKeyIn as "header" | "query" } })
              }
            >
              <MenuRadioItem value="header">Send as header</MenuRadioItem>
              <MenuRadioItem value="query">Send as query param</MenuRadioItem>
            </MenuRadioGroup>
          </>
        ) : null}
      </OptionMenu>
    ) : null;

  return (
    <div className="flex max-h-[45%] w-full shrink-0 flex-col border-b border-shell-divider">
      <SectionTabs
        label="Request"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "headers", label: "Headers", count: activeCount(request.headers) },
          { id: "body", label: "Body" },
          ...(tab === "params"
            ? [{ id: tab, label: "Params", count: activeCount(request.params) }]
            : []),
          ...(tab === "auth" ? [{ id: tab, label: "Auth" }] : []),
        ]}
        trailing={trailing}
      />

      <div className="min-h-0 overflow-y-auto pb-2">
        {tab === "headers" ? (
          <KeyValueRows
            rows={request.headers}
            onChange={(headers) => onChange({ headers })}
            noun="header"
          />
        ) : tab === "params" ? (
          <KeyValueRows rows={request.params} onChange={onParamsChange} noun="param" />
        ) : tab === "auth" ? (
          <AuthEditor auth={request.auth} onChange={(auth) => onChange({ auth })} />
        ) : bodyless ? (
          <p className="px-4 py-3 text-ui text-muted-foreground">
            {request.method} requests send no body.
          </p>
        ) : request.bodyMode === "none" ? (
          <p className="px-4 py-3 text-ui text-muted-foreground">The request sends no body.</p>
        ) : (
          <div className="px-4 py-3">
            <textarea
              value={request.body}
              onChange={(event) => onChange({ body: event.target.value })}
              placeholder={request.bodyMode === "form" ? "key=value&other=value" : BODY_PLACEHOLDER}
              aria-label="Request body"
              spellCheck={false}
              className="field-sizing-content block max-h-64 min-h-28 w-full resize-none px-[10px] py-2 bg-transparent font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground"
            />
          </div>
        )}
      </div>
    </div>
  );
}
