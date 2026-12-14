import { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { T, useGT, useMessages } from "gt-react";
import { useId } from "react";

import { accessConfig } from "../auth/ConnectAgentSurface";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

/** What agents here may do in an environment being linked, with what that does not allow. */
export function LinkAccessPicker({
  value,
  onChange,
  disabled = false,
  forWriting = false,
  target,
}: {
  readonly target?: string | undefined;
  readonly value: AuthMcpClientAccess;
  readonly onChange: (access: AuthMcpClientAccess) => void;
  readonly disabled?: boolean;
  /** The link is being made to send work over it, which read-only cannot take. */
  readonly forWriting?: boolean;
}) {
  const gt = useGT();
  const labelId = useId();
  const m = useMessages();
  const selected = accessConfig[value];
  return (
    <div className="space-y-1.5">
      <span id={labelId} className="block text-xs font-medium">
        {target === undefined ? <T>Agent access</T> : gt`Agent access on ${{ target }}`}
      </span>
      <Select
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (next !== null) onChange(next as AuthMcpClientAccess);
        }}
      >
        <SelectTrigger aria-labelledby={labelId}>
          <SelectValue>
            <span className="flex items-center gap-2">
              <selected.icon aria-hidden className="size-4" />
              {m(selected.label)}
            </span>
          </SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {AuthMcpClientAccess.literals
            .filter((option) => !forWriting || option !== "read-only")
            .map((option) => {
              const { label, description, icon: Icon } = accessConfig[option];
              return (
                <SelectItem key={option} value={option} hideIndicator>
                  <span className="grid min-w-0 gap-0.5 py-0.5">
                    <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                      <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                      {m(label)}
                    </span>
                    <span className="text-xs leading-4 text-muted-foreground">
                      {m(description)}
                    </span>
                  </span>
                </SelectItem>
              );
            })}
        </SelectPopup>
      </Select>
      <p className="text-xs text-muted-foreground">
        {m(selected.description)}{" "}
        <T>
          The agent’s own permissions still apply. Without full access, it can change only threads
          started through this link.
        </T>
      </p>
    </div>
  );
}
