import type { AutomationProps } from "./AutomationSection";
import { ChatOpsEndpoints } from "./ChatOpsEndpoints";
import { DispatchRules } from "./DispatchRules";
import { RecentDispatches } from "./RecentDispatches";

export function AutomationPanel(props: AutomationProps) {
  return (
    <div className="flex flex-col gap-8">
      <DispatchRules {...props} />
      <ChatOpsEndpoints {...props} />
      <RecentDispatches params={props.params} />
    </div>
  );
}
