import type { ContextAgentKagiSettings } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import type { Controls } from "./contextAgentSettingsControls";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** The tools the app's models call on their own: Kagi's web search and page reading. */
export function ToolSections(props: {
  readonly kagi: ContextAgentKagiSettings;
  readonly controls: Controls;
}) {
  const gt = useGT();
  return (
    <SettingsSection title={gt("Tools", { $context: "tools the context-agent app's models call" })}>
      <KagiRow kagi={props.kagi} controls={props.controls} />
      {props.kagi._tag === "KeyRegistered" ? (
        <KagiKeyRow controls={props.controls} />
      ) : (
        <KagiKeyForm controls={props.controls} />
      )}
    </SettingsSection>
  );
}

function KagiRow(props: { readonly kagi: ContextAgentKagiSettings; readonly controls: Controls }) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const row = searchable("context-agent-kagi");
  const { kagi } = props;
  return (
    <SettingsRow
      {...row}
      description={gt(
        "Models search the web and read pages with Kagi when they need to, in every project. Kagi charges for every call. A failed call is not tried again, and turning this off stops the very next call.",
      )}
      status={
        kagi._tag === "NoKey"
          ? gt("Register an API key below to turn it on.")
          : kagi._tag === "KeychainUnavailable"
            ? gt(
                "The context-agent app could not read this computer's keychain, so it cannot tell whether a key is saved.",
              )
            : undefined
      }
      control={
        <Switch
          checked={kagi._tag === "KeyRegistered" && kagi.enabled}
          disabled={props.controls.disabled || kagi._tag !== "KeyRegistered"}
          aria-label={row.title}
          onCheckedChange={(checked) =>
            void props.controls.run(
              { _tag: "SetKagiEnabled", enabled: checked },
              checked ? gt("Could not turn web search on") : gt("Could not turn web search off"),
            )
          }
        />
      }
    />
  );
}

function KagiKeyForm(props: { readonly controls: Controls }) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const row = searchable("context-agent-kagi-key");
  const [key, setKey] = useState("");
  const typed = key.trim();
  return (
    <SettingsRow
      {...row}
      description={
        <>
          <T>A key goes only to a context-agent app on this machine, and only into its keychain.</T>{" "}
          <T>Models, conversations and logs never see it. Saving it does not turn search on.</T>
        </>
      }
      control={
        <form
          className="flex w-full items-center gap-1 @min-[32rem]/settings-row:w-72"
          onSubmit={(event) => {
            event.preventDefault();
            if (typed === "") return;
            void props.controls
              .run({ _tag: "RegisterKagiKey", key: typed }, gt("Could not save the Kagi key"))
              .then((saved) => {
                if (saved) setKey("");
              });
          }}
        >
          <Input
            size="sm"
            type="password"
            autoComplete="off"
            aria-label={row.title}
            placeholder={gt("Key from kagi.com/api/keys")}
            value={key}
            disabled={props.controls.disabled}
            onValueChange={setKey}
          />
          <Button type="submit" size="xs" disabled={props.controls.disabled || typed === ""}>
            {gt("Save", { $context: "verb" })}
          </Button>
        </form>
      }
    />
  );
}

function KagiKeyRow(props: { readonly controls: Controls }) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const remove = async () => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt(
        "Remove the Kagi API key? The context-agent app deletes it from the keychain and turns web search off. To use Kagi again, enter a new key.",
      ),
      { variant: "destructive" },
    );
    if (!confirmed) return;
    await props.controls.run({ _tag: "RemoveKagiKey" }, gt("Could not remove the Kagi key"));
  };
  return (
    <SettingsRow
      {...searchable("context-agent-kagi-key")}
      description={gt("Saved in the context-agent app's keychain. It is not shown again.")}
      control={
        <Button
          type="button"
          size="xs"
          variant="destructive-outline"
          disabled={props.controls.disabled}
          onClick={() => void remove()}
        >
          <T>Remove key</T>
        </Button>
      }
    />
  );
}
