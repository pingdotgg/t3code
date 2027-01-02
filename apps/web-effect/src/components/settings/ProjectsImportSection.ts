import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { textDirection } from "@t3tools/shared/textDirection";

import { LinkButton, Settings } from "../../ui/index.ts";

/**
 * apps/web's ProjectsSettings ImportProjectsSection: opens the welcome page's project import for
 * the environment in scope, which reads `#projects:<id>`.
 */
export const ProjectsImportSection = <Msg>(
  h: Html.H<Msg>,
  m: M,
  environment: { readonly environmentId: EnvironmentId; readonly label: string } | null,
) => {
  if (environment === null) return null;
  const title = m(msg("Import projects and their threads"));
  return Settings.Section(h, {
    title,
    hideTitle: true,
    children: [
      Settings.Row(h, {
        title,
        description: h.span
          .attr("dir", textDirection(environment.label))
          .children(environment.label),
        control: LinkButton(h, {
          href: `/welcome#projects:${environment.environmentId}`,
          external: false,
          variant: "outline",
          size: "sm",
        }).children(m(msg({ context: "verb, opens a page" })`Open`)),
      }),
    ],
  });
};
