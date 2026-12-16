import type { ExtensionRouteProps } from "@t3tools/extension-api/web";
import {
  defineWebExtension,
  useExtensionQuery,
  useExtensionTranslation,
} from "@t3tools/extension-api/web";

import { ExamplePing } from "./contracts.ts";

function ExampleIcon(props: { readonly className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={props.className}>
      <circle cx="8" cy="8" r="6" fill="currentColor" />
    </svg>
  );
}

function ExampleHome() {
  const t = useExtensionTranslation();
  return <h1>{t("home.title")}</h1>;
}

function ExamplePerson({ params }: ExtensionRouteProps) {
  const t = useExtensionTranslation();
  const ping = useExtensionQuery(ExamplePing, { name: params.name ?? "" });
  return <p>{ping.value === undefined ? t("loading") : ping.value.greeting}</p>;
}

export const registerWebExtension = defineWebExtension((ctx) => {
  ctx.addTranslations("en", {
    "mode.label": "Example",
    "home.title": "Example home",
    loading: "Loading",
    "command.open": "Open the example",
  });
  ctx.addTranslations("de", { "mode.label": "Beispiel" });
  ctx.setMode({
    label: "mode.label",
    icon: ExampleIcon,
    routes: [
      { path: "", component: ExampleHome },
      { path: "people/$name", component: ExamplePerson, pane: true, title: (p) => p.name ?? "" },
    ],
  });
  ctx.addCommand({
    id: "open",
    label: "command.open",
    keywords: ["example"],
    run: (navigation) => navigation.navigate("/x/example"),
  });
});
