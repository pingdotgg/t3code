import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import { useQuestionAnswerReset } from "./useQuestionAnswerReset";

it("clears native text on each option selection while the draft stays empty", () => {
  const root = createRoot(document.createElement("div"));
  const field = document.createElement("input");
  const inputRef = {
    current: {
      clear: () => {
        field.value = "";
      },
    },
  };
  function Probe({ version }: { version: number }) {
    useQuestionAnswerReset(inputRef, version);
    return null;
  }
  const render = (version: number) => act(() => root.render(<Probe version={version} />));
  try {
    render(0);
    field.value = "new answer";
    render(0);
    expect(field.value).toBe("new answer");
    render(1);
    expect(field.value).toBe("");
    field.value = "another answer";
    render(2);
    expect(field.value).toBe("");
  } finally {
    act(() => root.unmount());
  }
});
