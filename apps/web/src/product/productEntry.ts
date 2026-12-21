import { COMPUTER_USE_WEB_FEATURE } from "@t3tools/computer-use-web/feature";
import { TASKS_WEB_FEATURE } from "@t3tools/tasks-web/feature";
import { CUE_PRODUCT_FLAGS, CUE_PRODUCT_SURFACES } from "@t3tools/shared/productFlags";

import { BOTS_WEB_FEATURE } from "../bots/feature";
import { LINKED_PROJECTS_WEB_FEATURE } from "../linkedProjects/feature";
import { USER_SURVEYS_WEB_FEATURE } from "../userSurvey/feature";
import { composeExperimentalWebFeatures } from "./WebProduct";

/**
 * The web product this build ships: core plus its web features, with the
 * upstream features Cue does not ship hidden and its own versions of
 * the replaceable surfaces. Another product build replaces this module with
 * its own composition.
 */
export const WEB_PRODUCT = composeExperimentalWebFeatures(
  [
    BOTS_WEB_FEATURE,
    COMPUTER_USE_WEB_FEATURE,
    LINKED_PROJECTS_WEB_FEATURE,
    TASKS_WEB_FEATURE,
    USER_SURVEYS_WEB_FEATURE,
  ],
  { flags: CUE_PRODUCT_FLAGS, surfaces: CUE_PRODUCT_SURFACES },
);
