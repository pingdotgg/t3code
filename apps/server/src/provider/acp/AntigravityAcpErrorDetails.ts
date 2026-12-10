import * as Schema from "effect/Schema";
import * as AcpErrors from "effect-acp/errors";

export const isAntigravityAcpRequestError = Schema.is(AcpErrors.AcpRequestError);

const MAX_DIAGNOSTIC_LENGTH = 16_384;
const readErrorData = Schema.decodeUnknownOption(
  Schema.Struct({
    details: Schema.optionalKey(Schema.Unknown),
    error: Schema.optionalKey(Schema.Unknown),
    error_subtype: Schema.optionalKey(Schema.Unknown),
    error_description: Schema.optionalKey(Schema.Unknown),
  }),
);
const INVALID_RAPT = /\binvalid_rapt\b/u;
const INVALID_GRANT = /\binvalid_grant\b/u;

export function antigravityAcpErrorText(error: AcpErrors.AcpRequestError): string {
  const data = readErrorData(error.data);
  const fields =
    typeof error.data === "string"
      ? [error.data]
      : data._tag === "Some"
        ? [
            data.value.details,
            data.value.error,
            data.value.error_subtype,
            data.value.error_description,
          ]
        : [];
  return [error.errorMessage, ...fields]
    .filter((field): field is string => typeof field === "string")
    .map((field) => field.slice(0, MAX_DIAGNOSTIC_LENGTH))
    .join("\n");
}

export function antigravityReauthenticationCode(text: string) {
  if (INVALID_RAPT.test(text)) return "invalid_rapt";
  if (INVALID_GRANT.test(text)) return "invalid_grant";
  return undefined;
}
