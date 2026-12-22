import type { EnvironmentId, UserInputAttachments } from "@t3tools/contracts";
import { Image } from "expo-image";
import { useMessages } from "gt-react-native";
import { Image as InlineImage, Pressable, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { secretRequestPrivacyNote } from "@t3tools/client-runtime/secret-request";
import type { getQuestionAnswerHistory } from "@t3tools/client-runtime/work-log/user-input";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { assetImageSource } from "../../lib/assetImageSource";
import { CONTEXT_CHIP_ICON_SOURCES } from "../../lib/contextChipIcons.generated";
import { useAssetUrl } from "../../state/assets";

function AnswerFile(props: {
  environmentId: EnvironmentId;
  attachment: UserInputAttachments[string][number];
}) {
  const resource = { _tag: "attachment", attachmentId: props.attachment.id } as const;
  const url = useAssetUrl(props.environmentId, resource);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={props.attachment.name}
      disabled={!url}
      onPress={() => {
        if (url) void tryOpenExternalUrl(url);
      }}
      className="gap-1"
    >
      {props.attachment.type === "image" && url ? (
        <Image
          source={assetImageSource(props.environmentId, resource, url)}
          cachePolicy="memory-disk"
          style={{ width: 160, height: 96 }}
          contentFit="contain"
        />
      ) : null}
      <Text className="text-sm text-foreground underline">{props.attachment.name}</Text>
    </Pressable>
  );
}

function SavedSecretLink(props: { name: string }) {
  const messages = useMessages();
  return (
    <Text
      accessibilityRole="link"
      className="font-t3-medium text-sm text-adaptive-emerald-700-300"
      onPress={() =>
        Dialog.alert(props.name, secretRequestPrivacyNote({ delivery: "file" }, messages))
      }
    >
      <InlineImage
        source={CONTEXT_CHIP_ICON_SOURCES.lock}
        tintColorClassName="accent-adaptive-emerald-700-300"
        style={{ width: 13, height: 13 }}
      />{" "}
      {props.name}
    </Text>
  );
}

export function QuestionAnswerHistory(props: {
  environmentId: EnvironmentId;
  entries: ReturnType<typeof getQuestionAnswerHistory>["entries"];
}) {
  return (
    <View className="ms-8 gap-2 pt-1.5">
      {props.entries.map(({ id, question, text, parts, attachments }) => (
        <View key={id} className="gap-1">
          {question ? <Text className="text-sm text-foreground-muted">{question}</Text> : null}
          {text ? (
            <Text className="ms-3 text-sm text-foreground">
              {parts.map((part) =>
                typeof part === "string" ? (
                  part
                ) : (
                  <SavedSecretLink key={part.start} name={part.name} />
                ),
              )}
            </Text>
          ) : null}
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
