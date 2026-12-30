import {
  type ServerSettings,
  type SourceControlWritingStyleMode,
  type SourceControlWritingStyleSettings,
} from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";

export const SOURCE_CONTROL_WRITING_STYLES: Readonly<
  Record<SourceControlWritingStyleMode, { readonly label: string; readonly description: string }>
> = {
  repo_conventions: {
    label: msg("Repository conventions"),
    description: msg(
      "Commit messages and pull request titles and descriptions match each project's history.",
    ),
  },
  conventional_commits: {
    label: msg("Conventional Commits"),
    description: msg(
      "Conventional Commit prefixes, with short pull request titles and descriptions.",
    ),
  },
  custom: {
    label: msg("Custom instructions"),
    description: msg(
      "Your instructions shape commit messages and pull request titles and descriptions.",
    ),
  },
};

export const CUSTOM_WRITING_PLACEHOLDER = msg(
  "Keep commit subjects under 60 characters. Keep pull request descriptions short and plain.",
);
export const REVIEW_GUIDE_INSTRUCTIONS_PLACEHOLDER = msg(
  "Show service interfaces before implementations. Skip test files unless they change behavior. Keep summaries to two sentences.",
);

type Target = { readonly settings: ServerSettings };

/** Each part of the writing style, or null where the targets differ. */
export function uniformWritingStyle(targets: readonly Target[]): {
  readonly [Field in keyof SourceControlWritingStyleSettings]:
    | SourceControlWritingStyleSettings[Field]
    | null;
} {
  const uniform = <Field extends keyof SourceControlWritingStyleSettings>(field: Field) => {
    const value = targets[0]?.settings.sourceControlWritingStyle[field];
    return value !== undefined &&
      targets.every((target) => target.settings.sourceControlWritingStyle[field] === value)
      ? value
      : null;
  };
  return {
    mode: uniform("mode"),
    customInstructions: uniform("customInstructions"),
    followChangeRequestTemplates: uniform("followChangeRequestTemplates"),
  };
}

export type SourceControlModelSetting =
  | "sourceControlWriterModelSelection"
  | "reviewGuideModelSelection";
