import type { LearningKind, LearningStatus } from "@t3tools/contracts";
import { type Msg, msg } from "gt-react";

export const LEARNING_KIND_LABELS: Readonly<Record<LearningKind, string | Msg>> = {
  correction: msg({ context: "kind of learning: the user corrected an agent" })`Correction`,
  pitfall: msg({ context: "kind of learning: an approach that failed" })`Pitfall`,
  project_fact: msg({ context: "kind of learning" })`Project fact`,
  preference: msg({ context: "kind of learning: how the user likes work done" })`Preference`,
};

export const LEARNING_STATUS_LABELS: Readonly<Record<LearningStatus, string | Msg>> = {
  active: msg({ context: "learning status" })`Active`,
  disabled: msg({ context: "learning status" })`Disabled`,
  superseded: msg({ context: "learning status: a newer one replaced it" })`Replaced`,
  archived: msg({ context: "learning status: unused for a long time" })`Archived`,
};
