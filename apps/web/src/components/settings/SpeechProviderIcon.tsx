import { elevenLabsIcon, openRouterIcon, xaiIcon } from "@t3tools/client-runtime/provider-clients";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { CLOUD_SPEECH_LABELS, type CloudSpeechProvider } from "@t3tools/contracts/speech";
import { CpuIcon, ServerIcon, Volume2Icon, VolumeXIcon } from "lucide-react";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderPackageIcon } from "../chat/ProviderPackageIcon";

export function SpeechProviderIcon({
  provider,
}: {
  provider: CloudSpeechProvider | ReadAloudSettings["provider"];
}) {
  if (provider === "off") return <VolumeXIcon aria-hidden className="size-4 shrink-0" />;
  if (provider === "system") return <Volume2Icon aria-hidden className="size-4 shrink-0" />;
  if (provider === "local") return <CpuIcon aria-hidden className="size-4 shrink-0" />;
  if (provider === "custom") return <ServerIcon aria-hidden className="size-4 shrink-0" />;
  if (provider === "openrouter")
    return <ProviderPackageIcon icon={openRouterIcon} aria-hidden className="size-4 shrink-0" />;
  if (provider === "elevenlabs")
    return <ProviderPackageIcon icon={elevenLabsIcon} aria-hidden className="size-4 shrink-0" />;
  if (provider === "xai")
    return <ProviderPackageIcon icon={xaiIcon} aria-hidden className="size-4 shrink-0" />;
  return (
    <ProviderInstanceIcon
      driverKind={ProviderDriverKind.make("codex")}
      displayName={CLOUD_SPEECH_LABELS.openai}
      iconClassName="size-4"
    />
  );
}
