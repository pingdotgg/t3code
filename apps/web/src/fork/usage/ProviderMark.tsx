import type { UsageReportingKind } from "@t3tools/contracts/usage";
import { ProviderInstanceIcon } from "~/components/chat/ProviderInstanceIcon";
import { REPORTING_PRESENTATION } from "~/components/usage/usageProviders";

export function ProviderMark({
  provider,
  className,
}: {
  readonly provider: UsageReportingKind;
  readonly className: string;
}) {
  const presentation = REPORTING_PRESENTATION[provider];
  if (presentation.driverKind === null) {
    return (
      <span
        aria-hidden
        className={`inline-block rounded-full ${className}`}
        style={{ backgroundColor: presentation.color }}
      />
    );
  }
  return (
    <ProviderInstanceIcon
      driverKind={presentation.driverKind}
      displayName={presentation.label}
      iconClassName={className}
    />
  );
}
