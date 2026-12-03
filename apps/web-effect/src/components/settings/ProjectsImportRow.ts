import type { EnvironmentId } from "@t3tools/contracts";
import type { Html } from "effect/ui/html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { LinkButton, Settings } from "../../ui/index.ts";

/**
 * apps/web's ProjectsSettings header: a bar above the scope sentence that opens the welcome page's
 * project import for the environment in scope. The welcome page reads `#projects:<id>`.
 */
export const ProjectsImportRow = <Msg>(
  h: Html.H<Msg>,
  m: M,
  environment: { readonly environmentId: EnvironmentId; readonly label: string } | null,
) =>
  environment === null
    ? null
    : h.div.class("shrink-0 border-b border-border/60 px-6 py-3").children(
        Settings.Row(h, {
          title: m(msg("Import projects and their threads")),
          description: environment.label,
          control: LinkButton(h, {
            href: `/welcome#projects:${environment.environmentId}`,
            external: false,
            variant: "outline",
            size: "sm",
          }).children(m(msg({ context: "verb, opens a page" })`Open`)),
        }),
      );
