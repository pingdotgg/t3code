import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { OrchestrationV2NativeChildWork } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { Button } from "../../ui/Button.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

const stepLabel = (type: string) => {
  const words = type.toLowerCase().replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** apps/mobile's NativeChildWorkSheet: read-only view of a provider-native subagent's children. */
export function NativeChildWorkSheet() {
  const theme = useTheme();
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["NativeChildWork"];
  const [queryAtom] = useState(() =>
    orchestrationEnvironment.nativeChildWork({
      environmentId: params.environmentId,
      input: { threadId: params.threadId },
    }),
  );
  const result = useAtomValue(queryAtom);
  const refresh = useAtomRefresh(queryAtom);
  const data = AsyncResult.getOrElse(result, () => null);
  const error =
    result._tag === "Failure"
      ? (errorDisplayMessage(Cause.squash(result.cause), m) ??
        m(msg("Could not load subagent work.")))
      : null;
  const pending = AsyncResult.isInitial(result) || result.waiting;
  const children = data?.children;

  return (
    <ScrollPage
      gap={16}
      paddingTop={12}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <Text fontSize={12} color={theme.secondary}>
        {m(msg("Read only. These subagents cannot take messages."))}
      </Text>
      {error !== null ? (
        <Text fontSize={14} color={theme.danger}>
          {error}
        </Text>
      ) : children === undefined ? (
        <Text fontSize={14} color={theme.secondary}>
          {m(msg("Loading…"))}
        </Text>
      ) : children.length === 0 ? (
        <Text fontSize={14} color={theme.secondary}>
          {m(msg("The provider has no record of which subagents this call started."))}
        </Text>
      ) : (
        children.map((child) => <NativeChild key={child.conversationId} child={child} />)
      )}
      <View layout={{ flexDirection: "row", justifyContent: "flex-end" }}>
        <Button label={m(msg("Refresh"))} tone="secondary" disabled={pending} onPress={refresh} />
      </View>
    </ScrollPage>
  );
}

function NativeChild(props: { readonly child: OrchestrationV2NativeChildWork }) {
  const theme = useTheme();
  const m = useMessages();
  const { child } = props;
  return (
    <View layout={{ gap: 8 }}>
      <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
        {child.role || m(msg("Subagent"))}
      </Text>
      <Text fontSize={14} lineHeight={20} color={theme.secondary}>
        {child.prompt}
      </Text>
      {child.truncated ? (
        <Text fontSize={12} color={theme.secondary}>
          {m(msg("Earlier steps are not shown."))}
        </Text>
      ) : null}
      {child.steps === null ? (
        <Text fontSize={12} color={theme.secondary}>
          {m(msg("No transcript yet."))}
        </Text>
      ) : (
        <View layout={{ flexDirection: "row", gap: 12 }}>
          <View layout={{ width: 1 }} style={{ background: theme.border }} />
          <View layout={{ flex: 1, gap: 8 }}>
            {child.steps.map((step) => (
              <View key={step.index} layout={{ gap: 4 }}>
                <Text fontSize={12} fontWeight="bold" color={theme.secondary}>
                  {stepLabel(step.type)}
                  {step.status !== null && step.status !== "DONE"
                    ? ` · ${stepLabel(step.status)}`
                    : ""}
                </Text>
                {step.toolCalls.length === 0 ? null : (
                  <Text fontSize={12} lineHeight={17} color={theme.foreground}>
                    {step.toolCalls.map((call) => `${call.name} ${call.input}`).join("\n")}
                  </Text>
                )}
                {step.text === null ? null : (
                  <Text fontSize={12} lineHeight={17} color={theme.foreground}>
                    {step.text}
                  </Text>
                )}
              </View>
            ))}
          </View>
        </View>
      )}
    </View>
  );
}
