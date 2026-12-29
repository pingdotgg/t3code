import {
  StackActions,
  useNavigation,
  useRoute,
  type StaticScreenProps,
} from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { botConversationStatus, botFailure } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { Bot } from "@t3tools/contracts/bots";
import { useMessages, useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ComposerEditor } from "../../components/ComposerEditor";
import {
  ComposerSurface,
  useComposerChrome,
  useComposerTextStyle,
} from "../../components/ComposerSurface";
import { ComposerActionButton } from "../../components/ComposerToolbar";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useComposerTextRole } from "../settings/appearance/useScaledTextRole";
import { botsEnvironment } from "./botsState";

type ChatParams = { readonly environmentId: string; readonly botId: string };

export function BotAvatar({ size = 44 }: { readonly size?: number }) {
  return (
    <View
      className="items-center justify-center rounded-full bg-primary"
      style={{ width: size, height: size }}
    >
      <SymbolView name="robot" size={size * 0.52} tintColorClassName="accent-primary-foreground" />
    </View>
  );
}

export function useBotStatus(environmentId: EnvironmentId, bot: Bot | undefined) {
  const m = useMessages();
  const thread = useQuietThreadShell(
    bot?.latestThreadId ? scopeThreadRef(environmentId, bot.latestThreadId) : null,
  );
  return botConversationStatus(bot, thread, m);
}

function useBot(params: ChatParams) {
  const environmentId = EnvironmentId.make(params.environmentId);
  const list = useEnvironmentQuery(botsEnvironment.list({ environmentId, input: {} }));
  return {
    environmentId,
    bot: list.data?.bots.find((candidate) => candidate.id === params.botId),
    loading: list.data === null && !list.error,
  };
}

function BotTitle(props: {
  readonly name: string;
  readonly status: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      className="flex-row items-center gap-2 active:opacity-70"
    >
      <BotAvatar size={34} />
      <View className="max-w-48 shrink">
        <Text numberOfLines={1} className="font-t3-semibold text-base text-header-foreground">
          {props.name}
        </Text>
        <Text numberOfLines={1} className="text-xs text-foreground-secondary">
          {props.status}
        </Text>
      </View>
    </Pressable>
  );
}

const renderTitle = (props: Parameters<typeof BotTitle>[0]) => () => <BotTitle {...props} />;

export function BotChatHeader(
  props: ChatParams & {
    readonly showWork?: boolean;
    readonly onToggleShowWork?: () => void;
  },
) {
  const gt = useGT();
  const navigation = useNavigation();
  const { bot, environmentId } = useBot(props);
  const { label } = useBotStatus(environmentId, bot);
  const open = () =>
    navigation.dispatch(StackActions.push("BotDetail", { environmentId, botId: props.botId }));
  const title = { name: bot?.name ?? gt`Bot`, status: label, onPress: open };
  const actions = [
    ...(props.onToggleShowWork
      ? [
          {
            accessibilityLabel: props.showWork
              ? gt`Hide internal bot work`
              : gt`Show internal bot work`,
            icon: (props.showWork ? "eye.slash" : "eye") as "eye" | "eye.slash",
            onPress: props.onToggleShowWork,
          },
        ]
      : []),
    { accessibilityLabel: gt`Bot settings`, icon: "gearshape" as const, onPress: open },
  ];
  return (
    <>
      <AppBar
        title={title.name}
        titleContent={<BotTitle {...title} />}
        onBack={() => navigation.goBack()}
        actions={actions}
      />
      {Platform.OS === "ios" ? (
        <NativeStackScreenOptions
          options={{ headerTitle: renderTitle(title) }}
          optionsVersion={[props.botId, title.name, label]}
        />
      ) : null}
    </>
  );
}

// The server assigns a bot thread on the first message. Later turns use ThreadRouteScreen.
export function NewBotChatScreen({ route }: StaticScreenProps<ChatParams>) {
  const gt = useGT();
  const navigation = useNavigation();
  const { key } = useRoute();
  const { bot, environmentId, loading } = useBot(route.params);
  const insets = useSafeAreaInsets();
  const chrome = useComposerChrome();
  const text = useComposerTextRole();
  const textStyle = useComposerTextStyle(text);
  const [height, setHeight] = useState(0);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const sending = useRef(false);
  const message = useAtomCommand(botsEnvironment.message, { label: "Bots", reportFailure: false });
  const send = async () => {
    if (!bot?.enabled || !draft.trim() || sending.current) return;
    sending.current = true;
    setBusy(true);
    setFailure(null);
    const result = await message({ environmentId, input: { botId: bot.id, text: draft.trim() } });
    sending.current = false;
    setBusy(false);
    if (result._tag === "Failure") {
      setFailure(botFailure(squashAtomCommandFailure(result)) ?? gt`Couldn't reach the bot.`);
    } else {
      navigation.dispatch({
        source: key,
        ...StackActions.replace("Thread", {
          environmentId,
          threadId: result.value.threadId,
          botId: bot.id,
        }),
      });
    }
  };
  return (
    <KeyboardAvoidingView
      behavior="padding"
      keyboardVerticalOffset={-insets.bottom}
      style={{ flex: 1 }}
    >
      <View className="flex-1 bg-screen" style={{ paddingBottom: insets.bottom + 8 }}>
        <BotChatHeader {...route.params} />
        <View className="flex-1 items-center justify-center gap-3 px-6">
          <BotAvatar size={56} />
          <Text className="font-t3-semibold text-lg">{bot?.name}</Text>
          {!loading && !bot?.enabled ? (
            <Text className="text-foreground-muted">
              {bot ? gt`Turn the bot on in settings to chat.` : gt`Bot not found`}
            </Text>
          ) : null}
        </View>
        {failure ? <Text className="px-5 py-2 text-danger-foreground">{failure}</Text> : null}
        {bot?.enabled ? (
          <View className="px-3">
            <ComposerSurface
              style={{ borderRadius: chrome.borderRadius, paddingVertical: chrome.paddingVertical }}
            >
              <View className="flex-row items-end pl-4 pr-1">
                <ComposerEditor
                  autoFocus
                  multiline
                  readOnly={busy}
                  value={draft}
                  onChangeText={setDraft}
                  placeholder={gt`Message ${{ name: bot.name }}`}
                  onSubmit={() => void send()}
                  submitTitle={gt`Send`}
                  textStyle={textStyle}
                  style={{
                    flex: 1,
                    height: Math.max(44, Math.min(height + 20, text.lineHeight * 5 + 20)),
                  }}
                  onContentSizeChange={(size) => setHeight(size.height)}
                />
                <ComposerActionButton
                  icon="arrow.up"
                  variant="primary"
                  accessibilityLabel={gt`Send`}
                  disabled={busy || !draft.trim()}
                  onPress={() => void send()}
                />
              </View>
            </ComposerSurface>
          </View>
        ) : null}
      </View>
    </KeyboardAvoidingView>
  );
}
