import type { CloudProjectEnvSpec, CloudRepository } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";

const variableNameExample = "API_TOKEN";

function PackageField({
  label,
  values,
  placeholder,
  onChange,
  disabled,
}: {
  label: string;
  values: readonly string[];
  placeholder: string;
  onChange: (values: string[]) => void;
  disabled: boolean;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState("");
  const add = () => {
    if (!draft.trim()) return;
    onChange([
      ...new Set([
        ...values,
        ...draft
          .trim()
          .split(/[\s,]+/)
          .filter(Boolean),
      ]),
    ]);
    setDraft("");
  };
  return (
    <div className="grid min-w-0 gap-1.5">
      <div className="flex items-end gap-1.5">
        <label className="grid min-w-0 flex-1 gap-1">
          {label}
          <Input
            disabled={disabled}
            size="sm"
            value={draft}
            placeholder={placeholder}
            spellCheck={false}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                add();
              }
            }}
          />
        </label>
        <Button
          size="icon-sm"
          variant="outline"
          aria-label={gt`Add ${{ label }}`}
          disabled={disabled || !draft.trim()}
          onClick={add}
        >
          <PlusIcon />
        </Button>
      </div>
      {values.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {values.map((value, index) => (
            <span
              key={value}
              className="inline-flex min-w-0 items-center gap-1 rounded-md bg-muted px-1.5 font-mono"
            >
              <span className="break-all">{value}</span>
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={disabled}
                aria-label={gt`Remove ${{ value }}`}
                onClick={() => onChange(values.filter((_, i) => i !== index))}
              >
                <XIcon />
              </Button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export function CloudEnvForm({
  draft,
  disabled,
  locked,
  onChange,
}: {
  draft: CloudProjectEnvSpec;
  disabled: boolean;
  locked: boolean;
  onChange: (next: CloudProjectEnvSpec) => void;
}) {
  const gt = useGT();
  const presets = useId();
  const { repositories, runtime, persistence } = draft;
  const update = (change: Partial<CloudProjectEnvSpec>) => onChange({ ...draft, ...change });
  const configure = (change: Partial<CloudProjectEnvSpec["runtime"]>) =>
    update({ runtime: { ...runtime, ...change } });
  const setRepo = (index: number, next: CloudRepository) =>
    update({ repositories: repositories.map((r, i) => (i === index ? next : r)) });
  const persistent = persistence.workspace === "named-volume";
  return (
    <div className="grid min-w-0 gap-4 text-xs">
      <div className="grid grid-cols-2 gap-3">
        <label className="grid gap-1">
          {gt`Display name`}
          <Input
            disabled={disabled}
            value={draft.displayName}
            onChange={(e) => update({ displayName: e.target.value })}
          />
        </label>
        <label className="grid gap-1">
          {gt`Project slug`}
          <Input
            disabled={disabled || locked}
            value={draft.projectSlug}
            onChange={(e) => update({ projectSlug: e.target.value })}
          />
        </label>
      </div>
      <div className="grid gap-2">
        <div className="flex items-center justify-between">
          <strong>{gt`GitHub repositories`}</strong>
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || repositories.length >= 50}
            onClick={() => update({ repositories: [...repositories, { url: "" }] })}
          >
            <PlusIcon />
            {gt`Add repository`}
          </Button>
        </div>
        {repositories.map((repo, i) => (
          // oxlint-disable-next-line react/no-array-index-key -- controlled slots have no local state and changing the URL must retain focus
          <div className="grid gap-2 rounded-lg border border-border p-3" key={i}>
            <div className="flex items-center gap-2">
              <Input
                size="sm"
                disabled={disabled}
                aria-label={gt`GitHub URL`}
                placeholder="https://github.com/owner/repo"
                value={repo.url}
                onChange={(e) => setRepo(i, { ...repo, url: e.target.value.trim() })}
              />
              <Button
                size="icon-sm"
                variant="ghost"
                disabled={disabled || repositories.length === 1}
                aria-label={gt`Remove repository`}
                onClick={() => update({ repositories: repositories.filter((_, n) => n !== i) })}
              >
                <XIcon />
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {(["branch", "path"] as const).map((key) => {
                const label = key === "branch" ? gt`Branch` : gt`Folder`;
                return (
                  <div key={key} className="min-w-24 flex-1">
                    <Input
                      disabled={disabled}
                      size="sm"
                      aria-label={label}
                      placeholder={label}
                      value={repo[key] ?? ""}
                      onChange={(e) => {
                        const next = { ...repo };
                        if (e.target.value) next[key] = e.target.value;
                        else delete next[key];
                        setRepo(i, next);
                      }}
                    />
                  </div>
                );
              })}
              <label className="flex items-center gap-2">
                <Switch
                  size="sm"
                  disabled={disabled}
                  checked={repo.shallow ?? false}
                  onCheckedChange={(shallow) => setRepo(i, { ...repo, shallow })}
                />
                {gt`Shallow clone`}
              </label>
            </div>
          </div>
        ))}
      </div>
      <div className="grid grid-cols-[2fr_1fr] gap-3">
        <label className="grid gap-1">
          {gt`Base image`}
          <Input
            disabled={disabled}
            list={presets}
            value={runtime.baseImage}
            onChange={(e) => configure({ baseImage: e.target.value })}
          />
          <datalist id={presets}>
            {[
              "node:24-bookworm",
              "node:22-bookworm-slim",
              "debian:bookworm-slim",
              "python:3.12-bookworm",
            ].map((image) => (
              <option key={image} value={image} />
            ))}
          </datalist>
        </label>
        <label className="grid gap-1">
          {gt`Node version`}
          <Input
            disabled={disabled}
            placeholder={gt`Default`}
            value={runtime.nodeVersion ?? ""}
            onChange={(e) => {
              const next = { ...runtime };
              if (e.target.value) next.nodeVersion = e.target.value;
              else delete next.nodeVersion;
              update({ runtime: next });
            }}
          />
        </label>
      </div>
      <div className="grid items-start gap-3 sm:grid-cols-3">
        {(
          [
            ["aptPackages", "apt", "jq"],
            ["npmPackages", "npm", "pnpm"],
            ["pythonPackages", "Python", "pytest"],
          ] as const
        ).map(([key, label, placeholder]) => (
          <PackageField
            key={key}
            disabled={disabled}
            label={label}
            placeholder={placeholder}
            values={runtime[key]}
            onChange={(values) => configure({ [key]: values })}
          />
        ))}
      </div>
      <PackageField
        disabled={disabled}
        label={gt`Environment variable names`}
        placeholder={variableNameExample}
        values={runtime.envVarNames}
        onChange={(envVarNames) => configure({ envVarNames })}
      />
      <div className="grid gap-2">
        <div className="flex items-center justify-between">
          {gt`Setup commands`}
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || runtime.setupCommands.length >= 20}
            onClick={() => configure({ setupCommands: [...runtime.setupCommands, ""] })}
          >
            <PlusIcon />
            {gt`Add command`}
          </Button>
        </div>
        {runtime.setupCommands.map((cmd, i) => (
          // oxlint-disable-next-line react/no-array-index-key -- a command can be repeated and editing its text must retain focus
          <div key={i} className="flex gap-2">
            <Textarea
              disabled={disabled}
              rows={2}
              aria-label={gt`Setup command`}
              value={cmd}
              onChange={(e) =>
                configure({
                  setupCommands: runtime.setupCommands.map((c, n) =>
                    n === i ? e.target.value : c,
                  ),
                })
              }
            />
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={disabled}
              aria-label={gt`Remove command`}
              onClick={() =>
                configure({ setupCommands: runtime.setupCommands.filter((_, n) => i !== n) })
              }
            >
              <XIcon />
            </Button>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-3 border-t border-border pt-3">
        <label className="flex items-center gap-2">
          <Switch
            disabled={disabled}
            checked={persistent}
            onCheckedChange={(checked) =>
              update({
                persistence: checked ? { workspace: "named-volume" } : { workspace: "container" },
              })
            }
          />
          {gt`Persistent workspace`}
        </label>
        {persistent ? (
          <div className="min-w-40 flex-1">
            <Input
              size="sm"
              disabled={disabled}
              aria-label={gt`Volume name`}
              placeholder={`t3-cloud-${draft.projectSlug}-workspace`}
              value={persistence.volumeName ?? ""}
              onChange={(e) =>
                update({
                  persistence: {
                    workspace: "named-volume",
                    ...(e.target.value ? { volumeName: e.target.value } : {}),
                  },
                })
              }
            />
          </div>
        ) : (
          <span className="text-destructive-foreground">{gt`Rebuilding deletes container-only files.`}</span>
        )}
      </div>
    </div>
  );
}
