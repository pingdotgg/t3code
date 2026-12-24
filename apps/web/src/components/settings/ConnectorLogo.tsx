import { PlugIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import {
  AtlassianBrandIcon,
  GoogleBrandIcon,
  IntercomBrandIcon,
  LinearBrandIcon,
  NotionBrandIcon,
  PostHogBrandIcon,
  SentryBrandIcon,
  StripeBrandIcon,
  SupabaseBrandIcon,
  VercelBrandIcon,
  type Icon,
} from "../Icons";
import type { ConnectorBrandId } from "./connectorCatalog";

const CONNECTOR_BRAND_ICONS: Readonly<Record<ConnectorBrandId, Icon>> = {
  google: GoogleBrandIcon,
  linear: LinearBrandIcon,
  notion: NotionBrandIcon,
  stripe: StripeBrandIcon,
  vercel: VercelBrandIcon,
  supabase: SupabaseBrandIcon,
  atlassian: AtlassianBrandIcon,
  sentry: SentryBrandIcon,
  posthog: PostHogBrandIcon,
  intercom: IntercomBrandIcon,
};

export function ConnectorLogo({
  brand,
  className,
}: {
  readonly brand: ConnectorBrandId | null;
  readonly className?: string;
}) {
  const BrandIcon = brand === null ? null : CONNECTOR_BRAND_ICONS[brand];
  return (
    <span
      data-connector-brand={brand ?? "custom"}
      aria-hidden="true"
      className={cn(
        "inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/40 text-foreground",
        className,
      )}
    >
      {BrandIcon ? (
        <BrandIcon className={brand === "vercel" ? "size-4" : "size-4.5"} aria-hidden="true" />
      ) : (
        <PlugIcon className="size-4 text-muted-foreground" aria-hidden="true" />
      )}
    </span>
  );
}
