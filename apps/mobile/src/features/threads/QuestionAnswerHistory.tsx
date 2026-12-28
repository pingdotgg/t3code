import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UserInputAttachments } from "@t3tools/contracts/providerPolicy";
import { Image } from "expo-image";
import { Pressable, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import type { getQuestionAnswerHistory } from "@t3tools/client-runtime/work-log/user-input";
import { AppText as Text } from "../../components/ui/AppText";
import { assetImageSource } from "../../lib/assetImageSource";
import { useAttachmentImageState } from "../../lib/useAttachmentImageState";
import { useAssetUrl } from "../../state/assets";

function AnswerFile(props: {
  environmentId: EnvironmentId;
  attachment: UserInputAttachments[string][number];
}) {
  const resource = { _tag: "attachment", attachmentId: props.attachment.id } as const;
  const isImage = props.attachment.type === "image";
  const remoteUrl = useAssetUrl(props.environmentId, resource);
  const { uri: imageUri } = useAttachmentImageState(props.environmentId, isImage ? resource : null);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={props.attachment.name}
      disabled={!remoteUrl}
      onPress={() => {
        if (remoteUrl) void tryOpenExternalUrl(remoteUrl);
      }}
      className="gap-1"
    >
      {isImage && imageUri ? (
        <Image
          source={assetImageSource(props.environmentId, resource, imageUri)}
          cachePolicy="memory-disk"
          style={{ width: 160, height: 96 }}
          contentFit="contain"
        />
      ) : null}
      <Text className="text-sm text-foreground underline">{props.attachment.name}</Text>
    </Pressable>
  );
}

export function QuestionAnswerHistory(props: {
  environmentId: EnvironmentId;
  entries: ReturnType<typeof getQuestionAnswerHistory>["entries"];
}) {
  return (
    <View className="ms-8 gap-2 pt-1.5">
      {props.entries.map(({ id, question, text, attachments }) => (
        <View key={id} className="gap-1">
          {question ? <Text className="text-sm text-foreground-muted">{question}</Text> : null}
          {text ? <Text className="ms-3 text-sm text-foreground">{text}</Text> : null}
          {attachments.map((attachment) => (
            <AnswerFile
              key={attachment.id}
              environmentId={props.environmentId}
              attachment={attachment}
            />
          ))}
        </View>
      ))}
    </View>
  );
}
