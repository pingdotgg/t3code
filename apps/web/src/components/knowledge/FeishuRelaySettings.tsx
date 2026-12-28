import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PipelineFeishuConfig } from "@t3tools/contracts/pipelineFeishu";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg, T, useMessages } from "gt-react";
import { useId, useState } from "react";

import { BwsKeyPicker } from "../settings/BwsKeyPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";

const decodeConfig = Schema.decodeUnknownOption(PipelineFeishuConfig);
const validToken = Schema.is(PipelineFeishuConfig.fields.relayToken);
const defaultProvider = SecretProviderId.make("bws");

export function FeishuRelaySettings(props: {
  readonly environmentId: EnvironmentId;
  readonly config: PipelineFeishuConfig;
  readonly projects: readonly { readonly id: ProjectId; readonly title: string }[];
  readonly providers: readonly { readonly id: SecretProviderId; readonly label: string }[];
  readonly onSave: (config: PipelineFeishuConfig) => void;
  readonly onTest: () => void;
  readonly busy: boolean;
}) {
  const m = useMessages();
  const id = useId();
  const [draft, setDraft] = useState(props.config);
  const [reference, setReference] = useState(props.config.relayToken?.reference ?? "");
  const available =
    props.providers.length === 0
      ? [{ id: defaultProvider, label: m(msg("Bitwarden Secrets Manager")) }]
      : props.providers;
  const provider = draft.relayToken?.provider ?? available[0]!.id;
  const [error, setError] = useState<"reference" | "config" | null>(null);
  const relayUrl = draft.relayUrl?.trim() || null;
  const relayToken = relayUrl ? { provider, reference: reference.trim() } : null;

  return (
    <form
      className="space-y-3 rounded-lg border border-border p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!validToken(relayToken)) {
          setError("reference");
          return;
        }
        const config = decodeConfig({ ...draft, relayUrl, relayToken });
        if (Option.isNone(config) || (relayUrl && !config.value.projectId)) {
          setError("config");
          return;
        }
        setError(null);
        props.onSave(config.value);
      }}
    >
      <div className="space-y-1">
        <label htmlFor={id + "-url"} className="text-sm font-medium">
          <T>Relay URL</T>
        </label>
        <Input
          id={id + "-url"}
          value={draft.relayUrl ?? ""}
          autoComplete="off"
          dir="ltr"
          placeholder="https://relay.example.com"
          onChange={(event) => setDraft({ ...draft, relayUrl: event.currentTarget.value })}
        />
      </div>
      {available.length > 1 ? (
        <div className="space-y-1">
          <label htmlFor={id + "-provider"} className="text-sm font-medium">
            <T>Bitwarden provider</T>
          </label>
          <Select
            value={provider}
            items={available.map((entry) => ({ value: entry.id, label: entry.label }))}
            onValueChange={(next) => {
              if (next && next !== provider) {
                setReference("");
                setDraft({ ...draft, relayToken: { provider: next, reference: "" } });
              }
            }}
          >
            <SelectTrigger id={id + "-provider"}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {available.map((entry) => (
                <SelectItem key={entry.id} value={entry.id}>
                  {entry.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}
      <div className="space-y-1">
        <label htmlFor={id + "-token"} className="text-sm font-medium">
          <T>Relay token reference</T>
        </label>
        <BwsKeyPicker
          key={provider}
          id={id + "-token"}
          environmentId={props.environmentId}
          label={m(msg("Relay token reference"))}
          provider={provider}
          reference={reference}
          suggestion="PIPELINE_RELAY_TOKEN"
          disabled={props.busy}
          onClear={() => setReference("")}
          onSelect={(value) => {
            setReference(value);
            setError(null);
          }}
        />
      </div>
      <div className="space-y-1">
        <label htmlFor={id + "-project"} className="text-sm font-medium">
          <T>Target multi-repo project</T>
        </label>
        <Select
          value={draft.projectId}
          items={props.projects.map((project) => ({ value: project.id, label: project.title }))}
          onValueChange={(projectId) => setDraft({ ...draft, projectId })}
        >
          <SelectTrigger id={id + "-project"}>
            <SelectValue placeholder={m(msg("Choose a project"))} />
          </SelectTrigger>
          <SelectPopup>
            {props.projects.map((project) => (
              <SelectItem key={project.id} value={project.id}>
                {project.title}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <label className="flex items-center justify-between gap-3 text-sm">
        <T>Reply in Feishu Topics</T>
        <Switch
          size="sm"
          checked={draft.replyInThread}
          onCheckedChange={(replyInThread) => setDraft({ ...draft, replyInThread })}
        />
      </label>
      <label className="flex items-center justify-between gap-3 text-sm">
        <T>Send automatic read-only replies</T>
        <Switch
          size="sm"
          checked={draft.autoReadOnlyReply}
          onCheckedChange={(autoReadOnlyReply) => setDraft({ ...draft, autoReadOnlyReply })}
        />
      </label>
      <label className="flex items-center justify-between gap-3 text-sm">
        <T>Notify owner when a thread needs input</T>
        <Switch
          size="sm"
          checked={draft.notifyOnNeedsYou}
          onCheckedChange={(notifyOnNeedsYou) => setDraft({ ...draft, notifyOnNeedsYou })}
        />
      </label>
      {error ? (
        <p role="alert" className="text-sm text-destructive-foreground">
          {error === "reference" ? (
            <T>Use a bws:// key reference, such as bws://PIPELINE_RELAY_TOKEN.</T>
          ) : (
            <T>Enter a secure Relay URL and choose a target project.</T>
          )}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" type="submit" disabled={props.busy}>
          <T>Save relay settings</T>
        </Button>
        <Button
          size="sm"
          type="button"
          variant="outline"
          disabled={props.busy || !props.config.relayUrl}
          onClick={props.onTest}
        >
          <T>Test connection</T>
        </Button>
      </div>
    </form>
  );
}
