import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { FormField, FormFieldGroup, FormRow } from "./form-field";
import { Input } from "./input";

describe("FormField", () => {
  it("links the label, description and error to the control", async () => {
    await using screen = await render(
      <FormFieldGroup heading="Details">
        <FormRow>
          <FormField
            label="Name"
            description="Shown in lists"
            error="Name is taken"
            required
            requiredLabel="required"
          >
            {(control) => <Input nativeInput {...control} />}
          </FormField>
        </FormRow>
      </FormFieldGroup>,
    );
    const input = screen.getByLabelText("Name", { exact: false });
    await expect.element(input).toHaveAttribute("aria-invalid", "true");
    await expect.element(input).toHaveAttribute("aria-required", "true");
    const element = input.element();
    const describedBy = element.getAttribute("aria-describedby")?.split(" ") ?? [];
    expect(describedBy).toHaveLength(2);
    expect(describedBy.map((id) => document.getElementById(id)?.textContent)).toEqual([
      "Shown in lists",
      "Name is taken",
    ]);
    expect(element.id).not.toBe("");
  });

  it("omits aria-describedby and aria-invalid when there is nothing to describe", async () => {
    await using screen = await render(
      <FormField label="Title">{(control) => <Input nativeInput {...control} />}</FormField>,
    );
    const input = screen.getByLabelText("Title");
    await expect.element(input).not.toHaveAttribute("aria-describedby");
    await expect.element(input).not.toHaveAttribute("aria-invalid");
  });
});
