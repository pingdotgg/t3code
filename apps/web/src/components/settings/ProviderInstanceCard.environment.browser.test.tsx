import { userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { ProviderEnvironmentSection } from "./ProviderInstanceCard";

const savedSecret = {
  name: "FAKE_API_KEY",
  value: "",
  sensitive: true,
  valueRedacted: true,
} as const;

describe("ProviderEnvironmentSection saved secrets", () => {
  it("requires a replacement before renaming or unlocking a stored secret", async () => {
    const onChange = vi.fn();
    await using screen = await render(
      <ProviderEnvironmentSection environment={[savedSecret]} onChange={onChange} />,
    );
    const name = screen.getByRole("textbox", { name: "Environment variable name 1" });
    const value = screen.getByLabelText("Environment variable value 1");
    const lock = screen.getByRole("button", {
      name: "Mark environment variable FAKE_API_KEY as sensitive",
    });

    await expect.element(name).toBeDisabled();
    await expect.element(lock).toBeDisabled();
    await userEvent.fill(value, "unused-draft");
    await userEvent.clear(value);
    await userEvent.tab();
    expect(onChange).not.toHaveBeenCalled();
    await expect.element(name).toBeDisabled();
    await expect.element(lock).toBeDisabled();

    await userEvent.fill(value, "fake-replacement");
    await userEvent.tab();
    expect(onChange).toHaveBeenLastCalledWith([
      { ...savedSecret, value: "fake-replacement", valueRedacted: false },
    ]);
    await expect.element(name).toBeEnabled();
    await expect.element(lock).toBeEnabled();
    await userEvent.fill(name, "RENAMED_KEY");
    await userEvent.tab();
    await userEvent.click(
      screen.getByRole("button", { name: "Mark environment variable RENAMED_KEY as sensitive" }),
    );
    expect(onChange).toHaveBeenLastCalledWith([
      { name: "RENAMED_KEY", value: "fake-replacement", sensitive: false, valueRedacted: false },
    ]);
    await userEvent.click(
      screen.getByRole("button", { name: "Remove environment variable RENAMED_KEY" }),
    );
    expect(onChange).toHaveBeenLastCalledWith([]);
  });
});

describe("ProviderEnvironmentSection external settings writes", () => {
  it("keeps a typed unpublished row when an external write redelivers the environment", async () => {
    const onChange = vi.fn();
    await using screen = await render(
      <ProviderEnvironmentSection environment={[]} onChange={onChange} />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    await userEvent.type(
      screen.getByRole("textbox", { name: "Environment variable name 1" }),
      "KEEP_ME_TYPED",
    );
    expect(onChange).not.toHaveBeenCalled();

    // A settings write from elsewhere on the instance redelivers a redacted, stored variable.
    await screen.rerender(
      <ProviderEnvironmentSection
        environment={[{ name: "OTHER_VAR", value: "", sensitive: true, valueRedacted: true }]}
        onChange={onChange}
      />,
    );

    await expect
      .element(screen.getByRole("textbox", { name: "Environment variable name 2" }))
      .toHaveValue("KEEP_ME_TYPED");
  });

  it("does not duplicate a redacted published row on the sibling reseed", async () => {
    const onChange = vi.fn();
    await using screen = await render(
      <ProviderEnvironmentSection environment={[]} onChange={onChange} />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Environment variable name 1" }),
      "STORE_ME",
    );
    await userEvent.fill(screen.getByLabelText("Environment variable value 1"), "fake-secret");
    await userEvent.tab();
    expect(onChange).toHaveBeenLastCalledWith([
      { name: "STORE_ME", value: "fake-secret", sensitive: true, valueRedacted: false },
    ]);

    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    await userEvent.type(
      screen.getByRole("textbox", { name: "Environment variable name 2" }),
      "UNPUBLISHED_ONE",
    );

    // The stored secret comes back redacted, so the rows reseed without matching the echo.
    await screen.rerender(
      <ProviderEnvironmentSection
        environment={[{ name: "STORE_ME", value: "", sensitive: true, valueRedacted: true }]}
        onChange={onChange}
      />,
    );

    await expect
      .element(screen.getByRole("textbox", { name: "Environment variable name 1" }))
      .toHaveValue("STORE_ME");
    await expect
      .element(screen.getByRole("textbox", { name: "Environment variable name 2" }))
      .toHaveValue("UNPUBLISHED_ONE");
  });

  it("keeps a committed but unpublishable row across an external write", async () => {
    const onChange = vi.fn();
    await using screen = await render(
      <ProviderEnvironmentSection environment={[]} onChange={onChange} />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Environment variable name 1" }),
      "KEEP-ME",
    );
    await userEvent.tab();
    expect(onChange).not.toHaveBeenCalled();

    await screen.rerender(
      <ProviderEnvironmentSection
        environment={[{ name: "OTHER_VAR", value: "", sensitive: true, valueRedacted: true }]}
        onChange={onChange}
      />,
    );
    await expect
      .element(screen.getByRole("textbox", { name: "Environment variable name 2" }))
      .toHaveValue("KEEP-ME");
  });

  it("drops an acknowledged row when an external write removes it", async () => {
    const onChange = vi.fn();
    await using screen = await render(
      <ProviderEnvironmentSection environment={[]} onChange={onChange} />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Environment variable name 1" }),
      "PUBLISH_ME",
    );
    await userEvent.tab();
    expect(onChange).toHaveBeenLastCalledWith([{ name: "PUBLISH_ME", value: "", sensitive: true }]);

    // The server echo acknowledges the publish and keeps the rows; nothing is republished.
    await screen.rerender(
      <ProviderEnvironmentSection
        environment={[{ name: "PUBLISH_ME", value: "", sensitive: true }]}
        onChange={onChange}
      />,
    );
    expect(onChange).toHaveBeenCalledTimes(1);
    const acknowledged = screen.getByRole("textbox", { name: "Environment variable name 1" });

    // Another client deletes the variable. The row must not come back.
    await screen.rerender(<ProviderEnvironmentSection environment={[]} onChange={onChange} />);
    await expect.element(acknowledged).not.toBeInTheDocument();
  });
});

describe("ProviderEnvironmentSection name validation", () => {
  it("marks names that hold back saving", async () => {
    await using screen = await render(
      <ProviderEnvironmentSection
        environment={[{ name: "BAD-REDACTED", value: "", sensitive: true, valueRedacted: true }]}
        onChange={vi.fn()}
      />,
    );
    const redactedName = screen.getByRole("textbox", { name: "Environment variable name 1" });
    await expect.element(redactedName).not.toHaveAttribute("aria-invalid");

    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    const name = screen.getByRole("textbox", { name: "Environment variable name 2" });
    await expect.element(name).not.toHaveAttribute("aria-invalid");

    await userEvent.fill(name, "MY-VAR");
    await userEvent.tab();
    await expect.element(name).toHaveAttribute("aria-invalid", "true");

    await userEvent.clear(name);
    await userEvent.fill(screen.getByLabelText("Environment variable value 2"), "1");
    await userEvent.tab();
    await expect.element(name).toHaveAttribute("aria-invalid", "true");

    await userEvent.fill(name, "MY_VAR");
    await userEvent.tab();
    await expect.element(name).not.toHaveAttribute("aria-invalid");
  });

  it("stops blocking saves after clearing a value or toggling sensitivity back on a blank row", async () => {
    const onChange = vi.fn();
    await using screen = await render(
      <ProviderEnvironmentSection
        environment={[{ name: "EXISTING_VAR", value: "one", sensitive: true }]}
        onChange={onChange}
      />,
    );
    const existingName = screen.getByRole("textbox", { name: "Environment variable name 1" });

    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    const clearedName = screen.getByRole("textbox", { name: "Environment variable name 2" });
    const clearedValue = screen.getByLabelText("Environment variable value 2");

    await userEvent.fill(clearedValue, "temp");
    await userEvent.tab();
    await expect.element(clearedName).toHaveAttribute("aria-invalid", "true");

    await userEvent.clear(clearedValue);
    await userEvent.tab();
    await expect.element(clearedName).not.toHaveAttribute("aria-invalid");

    await userEvent.fill(existingName, "UPDATED_VAR");
    await userEvent.tab();
    expect(onChange).toHaveBeenLastCalledWith([
      { name: "UPDATED_VAR", value: "one", sensitive: true },
    ]);

    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    const toggledName = screen.getByRole("textbox", { name: "Environment variable name 3" });
    const toggledLock = screen.getByRole("button", {
      name: "Mark environment variable 3 as sensitive",
    });

    await userEvent.click(toggledLock);
    await expect.element(toggledName).toHaveAttribute("aria-invalid", "true");

    await userEvent.click(toggledLock);
    await expect.element(toggledName).not.toHaveAttribute("aria-invalid");

    await userEvent.fill(existingName, "FINAL_VAR");
    await userEvent.tab();
    expect(onChange).toHaveBeenLastCalledWith([
      { name: "FINAL_VAR", value: "one", sensitive: true },
    ]);
  });
});
