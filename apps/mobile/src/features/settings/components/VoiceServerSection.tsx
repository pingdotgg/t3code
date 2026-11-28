import { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { voiceUploadSupported } from "../../../native/voiceUpload";
import { useEnvironmentPresentation } from "../../../state/presentation";
import { useVoiceServer } from "../../voice-input/voiceOutboxRuntime";
import { SettingsSection } from "./SettingsSection";

export function VoiceServerSection() {
  const gt = useGT();
  const server = useVoiceServer();
  const { presentation } = useEnvironmentPresentation(
    server ? EnvironmentId.make(server.environmentId) : null,
  );

  if (!voiceUploadSupported) return null;

  return (
    <>
      <SettingsSection title={gt("Voice server")}>
        {server ? (
          <ListRowLayout
            icon="desktopcomputer"
            label={gt("Transcribing on your computer")}
            description={presentation?.entry.target.label ?? gt("Connected environment")}
          />
        ) : (
          <ListRowLayout icon="desktopcomputer" label={gt("No voice server found")} />
        )}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          A computer running the T3 Code voice server transcribes your recordings. The app finds it
          through your connection to T3 Code on that computer. Recordings are kept until the text
          has arrived, even if you close the app, and you can send a message while still recording.
        </T>
      </Text>
    </>
  );
}
