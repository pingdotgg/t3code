import { ModelChoice } from "../../domain/composer/composerSchemas.ts";
import { storedJson } from "../../lib/storage.ts";

/**
 * apps/web composerDraftStore's sticky selection: the model last picked in any composer in this
 * browser. A new draft starts on it unless its project names a default model.
 */
export const StickyModel = storedJson("t3code.effect.composer.stickyModel", ModelChoice);
