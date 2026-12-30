import { PingEmojiCatalog, PingEmojiGlyph, usePingImagePreviews } from "./PingEmojiAdminImages";
import { useAtomValue } from "@effect/atom-react";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PING_EMOJI_BYTES, PingEmojiMime, PingEmojiName } from "@t3tools/contracts/pingAdmin";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "~/state/server";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useEnvironmentQuery } from "~/state/query";
import { SettingsSection } from "../../settings/settingsLayout";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { readFileAsBase64 } from "../teamRelayChat.logic";
import { useTeamRelayChatAction } from "../useTeamRelayChatAction";

const validName = Schema.is(PingEmojiName);
const validMime = Schema.is(PingEmojiMime);

export function PingEmojiAdmin({ environmentId }: { environmentId: EnvironmentId }) {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const allowed = useAtomValue(teamRelayEnvironment.chatAction.permissionAtom(environmentId));
  return allowed && isPingFeatureOn(config, "emoji") ? (
    <Editor environmentId={environmentId} />
  ) : null;
}

function Editor({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const overview = useEnvironmentQuery(
    teamRelayEnvironment.chatOverview({ environmentId, input: {} }),
  );
  const { act, busy, failure, setFailure } = useTeamRelayChatAction(environmentId);
  const [name, setName] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [version, setVersion] = useState(0);
  const emoji = overview.data?.emoji ?? [];
  const source = usePingImagePreviews(environmentId);
  const [limit, setLimit] = useState(50);
  const matches = emoji.filter((e) => e.name.includes(name));
  const replace = emoji.some((e) => e.name === name);
  const upload = async () => {
    if (!file || !validName(name)) return;
    if (file.size > PING_EMOJI_BYTES || !validMime(file.type)) {
      setFailure(gt`Choose a PNG, JPEG, WebP or GIF of at most 256 KiB.`);
      return;
    }
    try {
      const dataBase64 = await readFileAsBase64(file);
      if (await act({ _tag: "setEmoji", name, image: { mime: file.type, dataBase64 } })) {
        setFile(null);
        setVersion((v) => v + 1);
        setName("");
      }
    } catch {
      setFailure(gt`Could not read this image.`);
    }
  };
  return (
    <SettingsSection id="ping-emoji" title={gt`Custom emoji`}>
      <div className="grid gap-2 p-4 text-sm">
        <p className="text-muted-foreground">
          <T>
            Use 2–32 lowercase letters, numbers, plus signs, hyphens or underscores. Choose a PNG,
            JPEG, WebP or GIF of at most 256 KiB.
          </T>
        </p>
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={gt`Shortcode`}
          aria-label={gt`Emoji shortcode`}
        />
        <div className="flex flex-wrap items-center gap-2">
          <input
            key={version}
            type="file"
            accept={PingEmojiMime.literals.join(",")}
            aria-label={gt`Emoji image`}
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
          <Button
            size="sm"
            disabled={busy || !validName(name) || !file}
            onClick={() => void upload()}
          >
            {replace ? gt`Replace emoji` : gt`Add emoji`}
          </Button>
        </div>
        {failure || overview.error ? (
          <p role="alert" className="text-destructive">
            {failure ?? overview.error}
          </p>
        ) : null}
        <PingEmojiCatalog emoji={emoji} source={source}>
          <ul className="max-h-60 overflow-y-auto">
            {matches.slice(0, limit).map((e) => (
              <li key={e.name} className="flex items-center gap-2 py-1">
                <span className="text-2xl">
                  <PingEmojiGlyph text={":" + e.name + ":"} />
                </span>
                <code className="flex-1">:{e.name}:</code>
                <Button variant="outline" size="xs" onClick={() => setName(e.name)}>
                  <T>Replace</T>
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={busy}
                  onClick={() => void act({ _tag: "setEmoji", name: e.name, image: null })}
                >
                  <T>Remove</T>
                </Button>
              </li>
            ))}
          </ul>
          {limit < matches.length ? (
            <Button size="sm" variant="ghost" onClick={() => setLimit((n) => n + 50)}>
              <T>Show more emoji</T>
            </Button>
          ) : null}
        </PingEmojiCatalog>
      </div>
    </SettingsSection>
  );
}
