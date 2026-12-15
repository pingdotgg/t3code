import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import {
  useAnswerNeedAction,
  useCheckNowAction,
  useForemanSendAction,
  useSaveSpecAction,
} from "./actions";

function Probe() {
  const actions = [
    useForemanSendAction(),
    useCheckNowAction(),
    useAnswerNeedAction(),
    useSaveSpecAction(),
  ];
  return <p>{actions.map((action) => `${action.available}/${action.pending}`).join(" ")}</p>;
}

describe("factory actions", () => {
  it("are unavailable until the server side lands", () => {
    expect(renderToStaticMarkup(<Probe />)).toBe(
      "<p>false/false false/false false/false false/false</p>",
    );
  });
});
