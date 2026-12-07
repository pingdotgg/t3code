import { AuthMcpClientAccess, mcpClientScopes } from "@t3tools/contracts";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import { CircleHelpIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useId, type ReactNode } from "react";

import { accessConfig } from "../auth/ConnectAgentSurface";
import { Badge } from "../ui/badge";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

/** The scopes a level grants, as the chips every access picker shows under it. */
function LevelScopes({ access }: { readonly access: AuthMcpClientAccess }) {
  const m = useMessages();
  return (
    <span className="flex flex-wrap gap-1">
      {mcpClientScopes(access).map((scope) => {
        const option = AUTH_SCOPE_OPTIONS.find((candidate) => candidate.scope === scope);
        return (
          <Badge key={scope} size="sm" variant="outline">
            {option === undefined ? scope : m(option.title)}
          </Badge>
        );
      })}
    </span>
  );
}

/**
 * One access level for agents of another app or environment, each option with the scopes it
 * grants. `null` is a level the server cannot tell yet.
 */
export function AccessLevelSelect({
  value,
  onChange,
  disabled = false,
  forWriting = false,
  isAllowed = () => true,
  size,
  status,
  ...labelling
}: {
  readonly value: AuthMcpClientAccess | null;
  readonly onChange: (access: AuthMcpClientAccess) => void;
  readonly disabled?: boolean;
  /** Read-only cannot take the work this is for. */
  readonly forWriting?: boolean;
  /** Levels the person choosing may hand out; others show disabled. */
  readonly isAllowed?: (access: AuthMcpClientAccess) => boolean;
  readonly size?: "xs";
  /** Replaces the level's icon in the trigger, such as a spinner while a change saves. */
  readonly status?: ReactNode;
} & ({ readonly "aria-labelledby": string } | { readonly "aria-label": string })) {
  const m = useMessages();
  const gt = useGT();
  const selected = value === null ? null : accessConfig[value];
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null && next !== value) onChange(next as AuthMcpClientAccess);
      }}
    >
      <SelectTrigger {...labelling} {...(size === undefined ? {} : { size })}>
        <SelectValue>
          <span className="flex items-center gap-2">
            {status ??
              (selected === null ? (
                <CircleHelpIcon aria-hidden className="size-4" />
              ) : (
                <selected.icon aria-hidden className="size-4" />
              ))}
            {selected === null ? gt`Unknown` : m(selected.label)}
          </span>
        </SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {AuthMcpClientAccess.literals
          .filter((option) => !forWriting || option !== "read-only")
          .map((option) => {
            const { label, description, icon: Icon } = accessConfig[option];
            return (
              <SelectItem key={option} value={option} disabled={!isAllowed(option)} hideIndicator>
                <span className="grid min-w-0 gap-1 py-0.5">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    {m(label)}
                  </span>
                  <span className="text-xs leading-4 text-muted-foreground">{m(description)}</span>
                  <LevelScopes access={option} />
                </span>
              </SelectItem>
            );
          })}
      </SelectPopup>
    </Select>
  );
}

/** What agents here may do in an environment being linked, with what that does not allow. */
export function LinkAccessPicker({
  value,
  onChange,
  disabled = false,
  forWriting = false,
}: {
  readonly value: AuthMcpClientAccess;
  readonly onChange: (access: AuthMcpClientAccess) => void;
  readonly disabled?: boolean;
  /** The link is being made to send work over it, which read-only cannot take. */
  readonly forWriting?: boolean;
}) {
  const labelId = useId();
  const m = useMessages();
  return (
    <div className="space-y-1.5">
      <span id={labelId} className="block text-xs font-medium">
        <T>What agents here may do there</T>
      </span>
      <AccessLevelSelect
        aria-labelledby={labelId}
        value={value}
        onChange={onChange}
        disabled={disabled}
        forWriting={forWriting}
      />
      <p className="text-xs text-muted-foreground">
        {m(accessConfig[value].description)}{" "}
        <T>
          An agent never gets more access there than its own mode here. Below full access, it can
          change only threads this link started, not that machine's own threads, projects or
          settings.
        </T>
      </p>
    </div>
  );
}
