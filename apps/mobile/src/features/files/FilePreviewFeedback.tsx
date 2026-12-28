import { type DownloadProgress, downloadDetails } from "@t3tools/client-runtime/download-progress";
import { useAtomValue } from "@effect/atom-react";
import type * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react-native";
import { Progress } from "../../components/ui/Progress";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

export function FilePreviewLoading(props: {
  readonly message: string;
  readonly progress?: Atom.Atom<DownloadProgress | null> | undefined;
  readonly background?: "sheet" | "card";
}) {
  return (
    <View
      className={cn(
        "flex-1 items-center justify-center gap-3 px-6",
        props.background === "card" ? "bg-card" : "bg-sheet",
      )}
    >
      <AppActivityIndicator />
      <Text className="text-center text-sm text-foreground-muted">{props.message}</Text>
      {props.progress && <TextDownloadStatus progress={props.progress} />}
    </View>
  );
}

export function FilePreviewNotice(props: { readonly title?: string; readonly children: string }) {
  return (
    <View className="border-b border-warning-border bg-warning px-4 py-2">
      {props.title ? (
        <Text className="text-2xs font-t3-bold text-warning-foreground">
          {props.title.toUpperCase()}
        </Text>
      ) : null}
      <Text className="text-xs leading-snug text-warning-foreground">{props.children}</Text>
    </View>
  );
}

export function TextDownloadStatus(props: {
  readonly progress: Atom.Atom<DownloadProgress | null>;
}) {
  const progress = useAtomValue(props.progress);
  return progress ? (
    <View className="w-full px-6 py-3">
      <FileDownloadStatus progress={progress} />
    </View>
  ) : null;
}

export function FileDownloadStatus({ progress }: { readonly progress: DownloadProgress }) {
  const gt = useGT();
  const m = useMessages();
  const { amount, speed, percent, fraction } = downloadDetails(progress, m);
  return (
    <View className="w-full gap-2">
      <View className="flex-row flex-wrap justify-between gap-2">
        <Text className="font-t3-semibold text-sm text-foreground tabular-nums">{amount}</Text>
        <Text className="text-sm text-foreground-muted tabular-nums">
          {[speed, percent].filter(Boolean).join(" · ")}
        </Text>
      </View>
      {fraction === null ? null : <Progress label={gt`Downloading file…`} value={fraction} />}
    </View>
  );
}
