import { kinFold } from "@t3tools/client-runtime/kin/kinFold";
import { KIN_WAITING_COPY, KIN_WAITING_ROWS } from "@t3tools/client-runtime/kin/kinWaiting";
import type { KinWaitingControls } from "@t3tools/client-runtime/kin/react/kinWaitingHooks";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { IconButton } from "../../../components/ui/IconButton";
import { Sheet } from "../../../components/ui/Sheet";
import { cn } from "../../../lib/cn";

/**
 * The messages waiting for the agent's reply, opened from the pill's count: two lines of each
 * (a press shows it whole), whether it waits or why it is held, and Send now, Edit and Remove.
 */
export function KinWaitingSheet(props: {
  readonly waiting: KinWaitingControls;
  readonly onEdit: (body: string) => void;
  readonly onClose: () => void;
}) {
  const { waiting } = props;
  const [open, setOpen] = useState(false);
  // Rows shown whole: two that begin alike can be told apart before one is sent.
  const [whole, setWhole] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) =>
    setWhole((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const folded = kinFold(waiting.rows, KIN_WAITING_ROWS, open, KIN_WAITING_COPY);
  return (
    <Sheet title={KIN_WAITING_COPY.listLabel} onClose={props.onClose}>
      <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerClassName="px-5 pb-10">
        {folded.rows.map((row) => (
          <View key={row.id} className="flex-row items-center gap-1 border-b border-border py-2">
            <View className="min-w-0 flex-1 gap-0.5">
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: whole.has(row.id) }}
                onPress={() => toggle(row.id)}
              >
                <Text numberOfLines={whole.has(row.id) ? undefined : 2} className="text-sm">
                  {row.body}
                </Text>
              </Pressable>
              <Text
                numberOfLines={1}
                className={cn(
                  "text-xs font-t3-medium",
                  row.waiting ? "text-foreground-muted" : "text-warning-foreground",
                )}
              >
                {row.status}
              </Text>
              {row.error === null ? null : (
                <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
                  {row.error}
                </Text>
              )}
            </View>
            <Button
              size="compact"
              tone="text"
              label={KIN_WAITING_COPY.sendNow}
              accessibilityLabel={`${KIN_WAITING_COPY.sendNow}: ${row.line}`}
              onPress={() => void waiting.sendNow(row.id)}
            />
            <IconButton
              icon="pencil"
              accessibilityLabel={`${KIN_WAITING_COPY.edit}: ${row.line}`}
              onPress={() => {
                // Comes back only once its claim is won here.
                void waiting.take(row.id).then((body) => {
                  if (body !== null) props.onEdit(body);
                });
              }}
            />
            <IconButton
              icon="xmark"
              accessibilityLabel={`${KIN_WAITING_COPY.remove}: ${row.line}`}
              onPress={() => void waiting.remove(row.id)}
            />
          </View>
        ))}
        <View className="flex-row justify-end gap-2 pt-3">
          {folded.toggle === null ? null : (
            <Button
              size="compact"
              tone="text"
              label={folded.toggle}
              onPress={() => setOpen(!open)}
            />
          )}
          {waiting.rows.length < 2 ? null : (
            <Button
              size="compact"
              tone="secondary"
              label={KIN_WAITING_COPY.sendAll}
              onPress={() => void waiting.sendAll()}
            />
          )}
        </View>
      </ScrollView>
    </Sheet>
  );
}
