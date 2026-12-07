import type {
  ContextAgentClaudeImageConsent,
  ContextAgentImageSettings,
  ContextAgentKagiSettings,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import type { Controls } from "./contextAgentSettingsControls";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** The web search the app's models call on their own: Kagi's search and page reading. */
export function ToolSections(props: {
  readonly kagi: ContextAgentKagiSettings;
  readonly controls: Controls;
}) {
  const gt = useGT();
  return (
    <SettingsSection title={gt`Web search`}>
      <KagiRow kagi={props.kagi} controls={props.controls} />
      {props.kagi._tag === "KeyRegistered" ? (
        <KagiKeyRow controls={props.controls} />
      ) : (
        <KagiKeyForm controls={props.controls} />
      )}
    </SettingsSection>
  );
}

/**
 * Images the `/image` command makes with OpenAI, and whether a Claude conversation may send its
 * prompt there. The thread asks before each paid image; these say whether it may ask at all.
 */
export function ImageSections(props: {
  readonly image: ContextAgentImageSettings;
  readonly controls: Controls;
}) {
  const gt = useGT();
  return (
    <SettingsSection title={gt`Image generation`}>
      <ImageGenerationRow image={props.image} controls={props.controls} />
      <ClaudeImagesRow image={props.image} controls={props.controls} />
    </SettingsSection>
  );
}

function ImageGenerationRow(props: {
  readonly image: ContextAgentImageSettings;
  readonly controls: Controls;
}) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const row = searchable("context-agent-image-generation");
  return (
    <SettingsRow
      {...row}
      description={gt`The /image command makes an image with OpenAI from what you write after it, and asks before each one. Every image costs money, and the context-agent app needs an OpenAI API key. Nothing else makes images.`}
      control={
        <Switch
          checked={props.image.enabled}
          disabled={props.controls.disabled}
          aria-label={row.title}
          onCheckedChange={(checked) =>
            void props.controls.run(
              { _tag: "SetImageGeneration", enabled: checked },
              checked
                ? gt`Could not turn image generation on`
                : gt`Could not turn image generation off`,
            )
          }
        />
      }
    />
  );
}

function ClaudeImagesRow(props: {
  readonly image: ContextAgentImageSettings;
  readonly controls: Controls;
}) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const row = searchable("context-agent-claude-images");
  const { image } = props;
  const consents: { readonly [Consent in ContextAgentClaudeImageConsent]: string } = {
    disabled: gt({ context: "images in Claude conversations" })`Off`,
    ask: gt`Ask each time`,
    always: gt`Always allow`,
  };
  return (
    <SettingsRow
      {...row}
      description={gt`Claude does not make images, so an image asked for in a Claude conversation sends its prompt to OpenAI, and the OpenAI account pays for it. Being signed in to both does not allow it.`}
      status={image.enabled ? undefined : gt`Turn image generation on first.`}
      control={
        <Select
          value={image.claudeConsent}
          disabled={props.controls.disabled || !image.enabled}
          onValueChange={(consent) => {
            if (consent === null || consent === image.claudeConsent) return;
            void props.controls.run(
              { _tag: "SetClaudeImageConsent", consent },
              gt`Could not change images in Claude conversations`,
            );
          }}
        >
          <SelectTrigger aria-label={row.title} size="sm" className="w-40">
            <SelectValue>{consents[image.claudeConsent]}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="disabled">{consents.disabled}</SelectItem>
            <SelectItem value="ask">{consents.ask}</SelectItem>
            <SelectItem value="always">{consents.always}</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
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
      description={gt`Models search the web and read pages with Kagi when they need to, in every project. Kagi charges for every call. A failed call is not tried again, and turning this off stops the very next call.`}
      status={
        kagi._tag === "NoKey"
          ? gt`Register an API key below to turn it on.`
          : kagi._tag === "KeychainUnavailable"
            ? gt`The context-agent app could not read this computer's keychain, so it cannot tell whether a key is saved.`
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
              checked ? gt`Could not turn web search on` : gt`Could not turn web search off`,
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
              .run({ _tag: "RegisterKagiKey", key: typed }, gt`Could not save the Kagi key`)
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
            placeholder={gt`Key from kagi.com/api/keys`}
            value={key}
            disabled={props.controls.disabled}
            onValueChange={setKey}
          />
          <Button type="submit" size="xs" disabled={props.controls.disabled || typed === ""}>
            {gt({ context: "verb" })`Save`}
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
      gt`Remove the Kagi API key? The context-agent app deletes it from the keychain and turns web search off. To use Kagi again, enter a new key.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    await props.controls.run({ _tag: "RemoveKagiKey" }, gt`Could not remove the Kagi key`);
  };
  return (
    <SettingsRow
      {...searchable("context-agent-kagi-key")}
      description={gt`Saved in the context-agent app's keychain. It is not shown again.`}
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
