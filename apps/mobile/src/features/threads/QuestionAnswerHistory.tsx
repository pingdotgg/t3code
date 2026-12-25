import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UserInputAttachments } from "@t3tools/contracts/providerPolicy";
import { Image } from "expo-image";
import { I18nManager, Pressable, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import type { getQuestionAnswerHistory } from "@t3tools/client-runtime/work-log/user-input";
import { textDirection, withTextDirectionMark } from "@t3tools/shared/textDirection";
import { AppText as Text, type AppTextProps } from "../../components/ui/AppText";
import { assetImageSource } from "../../lib/assetImageSource";
import { useAssetUrl } from "../../state/assets";

export function QuestionAnswerText({
  children,
  ...props
}: Pick<AppTextProps, "className" | "numberOfLines"> & { children: string }) {
  const direction = textDirection(children);
  return (
    <Text
      {...props}
      style={{
        writingDirection: direction,
        // React Native swaps left and right in a right-to-left layout.
        textAlign: direction === "rtl" ? (I18nManager.isRTL ? "left" : "right") : undefined,
      }}
    >
      {withTextDirectionMark(children)}
    </Text>
  );
}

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

export function QuestionAnswerHistory(props: {
  environmentId: EnvironmentId;
  entries: ReturnType<typeof getQuestionAnswerHistory>["entries"];
}) {
  return (
    <View className="ms-8 gap-2 pt-1.5">
      {props.entries.map(({ id, question, text, attachments }) => (
        <View key={id} className="gap-1">
          {question ? (
            <QuestionAnswerText className="text-sm text-foreground-muted">
              {question}
            </QuestionAnswerText>
          ) : null}
          {text ? (
            <QuestionAnswerText className="ms-3 text-sm text-foreground">{text}</QuestionAnswerText>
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
