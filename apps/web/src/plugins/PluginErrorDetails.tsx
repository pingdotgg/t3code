import { T } from "gt-react";
import { ChevronRightIcon } from "lucide-react";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../components/ui/collapsible";

export function PluginErrorDetails({ error }: { readonly error: string }) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="mt-2 inline-flex items-center gap-1 text-2xs font-medium opacity-85 transition-opacity hover:opacity-100 data-panel-open:[&_svg]:rotate-90">
        <ChevronRightIcon className="size-3 shrink-0 transition-transform" />
        <T>Technical details</T>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap break-words rounded-md bg-current/10 px-2.5 py-2 font-mono text-2xs opacity-90">
          {error}
        </pre>
      </CollapsiblePanel>
    </Collapsible>
  );
}

export function PluginSafeModeMessage({
  stage,
}: {
  readonly stage: "compatibility" | "activation" | undefined;
}) {
  return stage === "compatibility" ? (
    <T>
      This plugin is not compatible with this version of Refresh, so it was paused. Update the
      plugin, then enable it again.
    </T>
  ) : (
    <T>This plugin ran into a problem while starting, so it was paused. Refresh keeps working.</T>
  );
}
