/**
 * PropertyPanel: key/value detail sections for the selected record. Each section has a title and
 * rows of label, value and optional hint; sections can be collapsible. Compose it with the
 * `PropertyPanel` slots object or use the `sections` prop for the common case.
 */
import { useState, type ComponentProps, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { CollapsibleSectionHeader } from "./collapsible-section-header";

export interface PropertyRow {
  readonly id?: string;
  readonly label: ReactNode;
  readonly value: ReactNode;
  readonly hint?: ReactNode;
}

export interface PropertySectionData {
  readonly id: string;
  readonly title: ReactNode;
  readonly rows: ReadonlyArray<PropertyRow>;
  readonly collapsible?: boolean;
  readonly defaultCollapsed?: boolean;
}

function Root({
  density = "default",
  className,
  ...props
}: ComponentProps<"div"> & { density?: "compact" | "default" }) {
  return (
    <div
      data-slot="property-panel"
      data-density={density}
      className={cn("flex min-w-0 flex-col gap-3 text-xs", className)}
      {...props}
    />
  );
}

function Section({
  title,
  collapsible = false,
  defaultCollapsed = false,
  className,
  children,
  ...props
}: Omit<ComponentProps<"section">, "title"> & {
  title: ReactNode;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
}) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const expanded = !collapsible || !collapsed;
  return (
    <section
      data-slot="property-panel-section"
      className={cn("flex min-w-0 flex-col gap-1", className)}
      {...props}
    >
      {collapsible ? (
        <CollapsibleSectionHeader expanded={expanded} onClick={() => setCollapsed(!collapsed)}>
          {title}
        </CollapsibleSectionHeader>
      ) : (
        <h3 className="px-2 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
          {title}
        </h3>
      )}
      {expanded ? (
        <dl
          data-slot="property-panel-rows"
          className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-3 gap-y-1 px-2 in-data-[density=compact]:gap-y-0.5"
        >
          {children}
        </dl>
      ) : null}
    </section>
  );
}

function Row({ label, value, hint, className }: PropertyRow & { className?: string }) {
  return (
    <div
      data-slot="property-panel-row"
      className={cn("col-span-2 grid grid-cols-subgrid", className)}
    >
      <dt className="min-w-0 truncate text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-foreground">
        <span data-slot="property-panel-value">{value}</span>
        {hint ? (
          <span data-slot="property-panel-hint" className="block text-3xs text-muted-foreground">
            {hint}
          </span>
        ) : null}
      </dd>
    </div>
  );
}

function Sections({
  sections,
  ...props
}: ComponentProps<typeof Root> & { sections: ReadonlyArray<PropertySectionData> }) {
  return (
    <Root {...props}>
      {sections.map((section) => (
        <Section
          key={section.id}
          title={section.title}
          collapsible={section.collapsible ?? false}
          defaultCollapsed={section.defaultCollapsed ?? false}
        >
          {section.rows.map((row, index) => (
            <Row key={row.id ?? index} {...row} />
          ))}
        </Section>
      ))}
    </Root>
  );
}

export const PropertyPanel = { Root, Section, Row, Sections };
