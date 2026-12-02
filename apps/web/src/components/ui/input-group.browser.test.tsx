import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { InputGroup, InputGroupInput } from "./input-group";

it("styles the group as invalid only when its input is aria-invalid", async () => {
  await using screen = await render(
    <div className="flex flex-col gap-2">
      <InputGroup data-testid="plain">
        <InputGroupInput aria-label="Plain" />
      </InputGroup>
      <InputGroup data-testid="valid">
        <InputGroupInput aria-label="Valid" aria-invalid={false} />
      </InputGroup>
      <InputGroup data-testid="invalid">
        <InputGroupInput aria-label="Invalid" aria-invalid />
      </InputGroup>
    </div>,
    { router: false /* styling only, no navigation */ },
  );
  const borderColor = (testId: string) =>
    getComputedStyle(screen.getByTestId(testId).element()).borderColor;

  expect(borderColor("valid")).toBe(borderColor("plain"));
  expect(borderColor("invalid")).not.toBe(borderColor("plain"));
});
