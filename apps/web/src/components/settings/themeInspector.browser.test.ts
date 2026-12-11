import "../../index.css";

import { expect, it } from "vite-plus/test";

import {
  getStandardThemeColors,
  getThemeColorVariable,
  type ThemeColorRole,
} from "../../themePalette";
import {
  inspectThemeRoleAtElement,
  inspectThemeRoleFromUtilitiesAtElement,
} from "./themeInspector";

it.each([
  [
    "selected and highlighted option",
    false,
    "data-selected:bg-foreground/[0.08] data-highlighted:bg-accent",
    "selected highlighted",
    null,
    "text",
  ],
  [
    "checked switch",
    true,
    "data-checked:bg-primary data-unchecked:bg-input",
    "checked",
    "messageAction",
    "messageAction",
  ],
  [
    "pressed segmented toggle",
    false,
    "data-pressed:bg-background dark:data-pressed:bg-input/72",
    "pressed",
    "canvas",
    "canvas",
  ],
  [
    "dark pressed segmented toggle",
    true,
    "data-pressed:bg-background dark:data-pressed:bg-input/72",
    "pressed",
    null,
    "input",
  ],
  [
    "dark pressed outline toggle",
    true,
    "bg-background dark:bg-input/32 dark:data-pressed:bg-input",
    "pressed",
    "input",
    "input",
  ],
  [
    "dark unchecked checkbox",
    true,
    "bg-background dark:not-data-checked:bg-input/32",
    "unchecked",
    "input",
    "input",
  ],
  ["transparent and accent base colors", false, "bg-transparent bg-accent", "", null, "text"],
] as const)("reads the %s", (_name, dark, className, states, utilityRole, paintedRole) => {
  const parent = document.createElement("div");
  parent.className = "bg-card";
  const element = parent.appendChild(document.createElement("div"));
  element.className = className;
  for (const state of states.split(" ").filter(Boolean)) element.setAttribute(`data-${state}`, "");
  const root = document.documentElement;
  const colors = Object.entries(getStandardThemeColors(dark ? "dark" : "light")).map(
    ([role, value]) => [getThemeColorVariable(role as ThemeColorRole), value] as const,
  );
  root.classList.toggle("dark", dark);
  root.dataset.themeId = "inspector-test";
  for (const [variable, value] of colors) root.style.setProperty(variable, value);
  document.body.append(parent);
  try {
    expect(inspectThemeRoleFromUtilitiesAtElement(element)?.role ?? null).toBe(utilityRole);
    const inspection = inspectThemeRoleAtElement(element);
    expect(
      inspection && { role: inspection.role, isElement: inspection.element === element },
    ).toEqual(paintedRole && { role: paintedRole, isElement: true });
  } finally {
    parent.remove();
    root.classList.remove("dark");
    delete root.dataset.themeId;
    for (const [variable] of colors) root.style.removeProperty(variable);
  }
});
