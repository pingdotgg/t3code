import {
  ComputerUseClickControlInput,
  ComputerUseEnterTextInput,
  ComputerUseErrorCode,
  ComputerUseRequestAccessInput,
  type ComputerUseWindowStateResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ComputerUseError,
  type ComputerUseService,
  type ComputerUseTransportCaller,
} from "../../../computerUse/ComputerUseService.ts";

const makeDecode = <S extends Schema.Decoder<unknown>>(schema: S) => {
  const decode = Schema.decodeUnknownOption(schema, { onExcessProperty: "error" });
  return (input: unknown) =>
    Effect.fromOption(decode(input)).pipe(
      Effect.mapError(() => new ComputerUseError({ code: "INVALID_INPUT" })),
    );
};
const decodeAccess = makeDecode(ComputerUseRequestAccessInput);
const decodeObservation = makeDecode(
  Schema.Struct({ includeScreenshot: Schema.optionalKey(Schema.Boolean) }),
);
const decodeClick = makeDecode(ComputerUseClickControlInput);
const decodeText = makeDecode(ComputerUseEnterTextInput);
const isErrorCode = Schema.is(ComputerUseErrorCode);

type Content =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: "image/png" };
const text = (value: string): Content => ({ type: "text", text: value });
const success = (content: readonly Content[]) => ({ isError: false, content });
const failure = (code: string) => ({ isError: true, content: [text(code)] });

const windowContent = ({
  screenshotBase64,
  screenshotMimeType,
  ...window
}: ComputerUseWindowStateResult) => [
  text(JSON.stringify(window)),
  ...(screenshotBase64 && screenshotMimeType === "image/png"
    ? [{ type: "image" as const, data: screenshotBase64, mimeType: screenshotMimeType }]
    : []),
];

// No call or service span may capture execution exits carrying private window data.
export const call = Effect.fnUntraced(
  function* (
    service: ComputerUseService["Service"],
    caller: ComputerUseTransportCaller | undefined,
    name: string,
    input: unknown,
  ) {
    if (!caller || !(yield* service.isAvailableForCaller(caller))) {
      return failure("Computer Use is unavailable for this session.");
    }
    const args = input === undefined ? {} : input;
    switch (name) {
      case "computer_use_request_access": {
        const request = yield* decodeAccess(args);
        const grant = yield* service.requestAccess(caller, request);
        return success([text(`The local user granted ${grant.accessLevel} access to one window.`)]);
      }
      case "computer_use_get_window_state": {
        const { includeScreenshot } = yield* decodeObservation(args);
        const observation = yield* service.getWindowState(caller, {
          screenshot: includeScreenshot ?? true,
        });
        return success(windowContent(observation));
      }
      case "computer_use_click_control":
      case "computer_use_enter_text": {
        const result =
          name === "computer_use_click_control"
            ? yield* service.clickControl(caller, yield* decodeClick(args))
            : yield* service.enterText(caller, yield* decodeText(args));
        const readback = result.readback === undefined ? [] : windowContent(result.readback);
        return success([
          text(
            result.effect === "unconfirmed"
              ? "Delivery unconfirmed. Inspect the readback (or get a fresh window state) before acting. Do not retry blindly."
              : result.effect === "confirmed"
                ? "Delivery confirmed."
                : "The host refused delivery.",
          ),
          ...readback,
        ]);
      }
      default:
        return failure("Unknown Computer Use tool.");
    }
  },
  Effect.catchTags({
    ComputerUseError: (error) =>
      Effect.succeed(
        failure(isErrorCode(error.code) ? error.code : "Computer Use operation failed."),
      ),
  }),
  Effect.catchDefect(() => Effect.succeed(failure("Computer Use operation failed."))),
  Effect.withTracerEnabled(false),
);
