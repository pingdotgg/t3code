import { usageAccessReadsSentence } from "@t3tools/client-runtime/state/usage-access";
import {
  type ProviderInstanceConfig,
  withProviderUsageAccess,
} from "@t3tools/contracts/providerInstance";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ToggleRow } from "./controls.tsx";

/** Whether T3 Code may read an agent's usage, and what it reads. */
export function ProviderUsageAccess(props: {
  readonly instance: ProviderInstanceConfig;
  readonly disabled: boolean;
  readonly onApply: (next: ProviderInstanceConfig) => void;
}) {
  const m = useMessages();
  const { instance } = props;
  const reads = usageAccessReadsSentence(instance.driver, m);
  if (reads === null) return null;
  return (
    <GroupedSection footer={reads}>
      <ToggleRow
        title={m(msg("Show in Usage"))}
        value={instance.usageAccess === "allowed"}
        disabled={props.disabled}
        onChange={(allowed) =>
          props.onApply(
            withProviderUsageAccess(instance, instance.driver, allowed ? "allowed" : "denied"),
          )
        }
      />
    </GroupedSection>
  );
}
