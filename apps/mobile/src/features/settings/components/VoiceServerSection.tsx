import { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { voiceUploadSupported } from "../../../native/voiceUpload";
import { useEnvironmentPresentation } from "../../../state/presentation";
import { useVoiceServers } from "../../voice-input/voiceOutboxRuntime";
import { SettingsSection } from "./SettingsSection";

function VoiceServerRow(props: { readonly environmentId: string }) {
  const gt = useGT();
  const { presentation } = useEnvironmentPresentation(EnvironmentId.make(props.environmentId));
  return (
    <ListRowLayout
      icon="desktopcomputer"
      label={presentation?.entry.target.label ?? gt("Connected environment")}
      description={gt("Transcribes recordings")}
    />
  );
}

export function VoiceServerSection() {
  const gt = useGT();
  const servers = useVoiceServers();

  if (!voiceUploadSupported) return null;

  return (
    <>
      <SettingsSection title={gt("Voice servers")}>
        {servers.size > 0 ? (
          [...servers.keys()].map((environmentId) => (
            <VoiceServerRow key={environmentId} environmentId={environmentId} />
          ))
        ) : (
          <ListRowLayout icon="desktopcomputer" label={gt("No voice server found")} />
        )}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Every computer running the T3 Code voice server can transcribe your recordings. A
          recording goes to the computer of its chat, or to another connected one when that computer
          has none. Recordings are kept until the text has arrived, even if you close the app, and
          you can send a message while still recording.
        </T>
      </Text>
    </>
  );
}
