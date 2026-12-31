/**
 * Validates native `promptSecrets` results against the requested field count. Any blank or
 * whitespace-only entry rejects the submission so a native dialog cannot submit empty secrets.
 */
export function validatePromptSecretsValues(
  fieldCount: number,
  values: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> | undefined {
  if (fieldCount <= 0 || values === undefined || values.length !== fieldCount) {
    return undefined;
  }
  return values.every((value) => value.trim().length > 0) ? values : undefined;
}
