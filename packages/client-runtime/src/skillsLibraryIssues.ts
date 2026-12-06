import { part, plural } from "gt-i18n";
import type { SkillsLibraryStatus } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export interface SkillsLibraryIssue {
  readonly key: string;
  readonly name: string;
  readonly kind: string;
  readonly paths: readonly string[];
  readonly guidance: string;
}

export function skillsLibraryIssues(
  status: SkillsLibraryStatus,
  resolve: M = mFallback,
): SkillsLibraryIssue[] {
  return [
    ...status.conflicts.map((conflict) =>
      conflict.reason === "outsideLink"
        ? {
            key: `conflict:${conflict.name}`,
            name: conflict.name,
            kind: resolve(msg("Link outside the skill")),
            paths: conflict.paths,
            guidance: resolve(
              msg(
                "The second path is a link inside the skill whose target lies outside it. Replace the link with the file before refreshing.",
              ),
            ),
          }
        : {
            key: `conflict:${conflict.name}`,
            name: conflict.name,
            kind: resolve(msg("Copies differ")),
            paths: conflict.paths,
            guidance: resolve(msg("These copies differ. Keep one copy before refreshing.")),
          },
    ),
    ...status.nameMismatches.map((mismatch) => ({
      key: `name:${mismatch.name}`,
      name: mismatch.name,
      kind: resolve(
        msg`Named "${{
          name: mismatch.frontmatterName,
        }}" in SKILL.md`,
      ),
      paths: [],
      guidance: resolve(
        msg`Some providers use the folder name and others use "${{
          name: mismatch.frontmatterName,
        }}".`,
      ),
    })),
  ];
}

export function skillsLibraryIssueSummary(
  status: SkillsLibraryStatus,
  resolve: M = mFallback,
): string | null {
  const parts = [
    status.conflicts.length === 0
      ? null
      : resolve(
          msg`${plural(
            {
              count: status.conflicts.length,
            },
            {
              one: part`${{
                count: status.conflicts.length,
              }} conflict`,
              other: part`${{
                count: status.conflicts.length,
              }} conflicts`,
            },
          )}`,
        ),
    status.nameMismatches.length === 0
      ? null
      : resolve(
          msg`${plural(
            {
              count: status.nameMismatches.length,
            },
            {
              one: part`${{
                count: status.nameMismatches.length,
              }} name mismatch`,
              other: part`${{
                count: status.nameMismatches.length,
              }} name mismatches`,
            },
          )}`,
        ),
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join(" · ");
}

export function filterSkillsLibraryIssues(
  issues: readonly SkillsLibraryIssue[],
  query: string,
): readonly SkillsLibraryIssue[] {
  const needle = query.trim().toLowerCase();
  return needle
    ? issues.filter((issue) =>
        [issue.name, issue.kind, ...issue.paths].some((text) =>
          text.toLowerCase().includes(needle),
        ),
      )
    : issues;
}
