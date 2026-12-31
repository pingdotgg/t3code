export interface PromptSecretFieldRequirement {
  readonly optional?: boolean;
}

/**
 * Validates native `promptSecrets` results against the requested fields. Every required field
 * (and at least one field overall) must be non-blank, matching `secretRequestAnswerInput`.
 */
export function validatePromptSecretsValues(
  fields: ReadonlyArray<PromptSecretFieldRequirement>,
  values: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> | undefined {
  if (fields.length === 0 || values === undefined || values.length !== fields.length) {
    return undefined;
  }
  let hasValue = false;
  for (let index = 0; index < fields.length; index += 1) {
    const filled = (values[index] ?? "").trim().length > 0;
    if (filled) {
      hasValue = true;
    } else if (fields[index]?.optional !== true) {
      return undefined;
    }
  }
  return hasValue ? values : undefined;
}
