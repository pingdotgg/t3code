import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { Component, type ReactNode } from "react";

import { recordStartupCrash } from "../features/settings/crashLog.ts";
import { useMessages } from "../i18n/messages.ts";
import { Button } from "../ui/Button.tsx";
import { useTheme } from "../ui/theme.ts";
import { useInspectorPane } from "./splitView.ts";

interface ScreenErrorBoundaryProps {
  readonly children: ReactNode;
  /** A new value draws the screen again after a failure. */
  readonly resetKey: unknown;
}

interface ScreenErrorBoundaryState {
  readonly failure: { readonly error: unknown } | null;
  readonly resetKey: unknown;
}

/** Keeps a screen that fails to draw from taking down the navigator and the app around it. */
export class ScreenErrorBoundary extends Component<
  ScreenErrorBoundaryProps,
  ScreenErrorBoundaryState
> {
  override state: ScreenErrorBoundaryState = { failure: null, resetKey: this.props.resetKey };

  static getDerivedStateFromProps(
    { resetKey }: ScreenErrorBoundaryProps,
    state: ScreenErrorBoundaryState,
  ): ScreenErrorBoundaryState | null {
    return Object.is(resetKey, state.resetKey) ? null : { failure: null, resetKey };
  }

  static getDerivedStateFromError(error: unknown): Partial<ScreenErrorBoundaryState> {
    return { failure: { error } };
  }

  override componentDidCatch(error: unknown, info: { readonly componentStack?: string | null }) {
    void recordStartupCrash(error, info.componentStack ?? undefined);
  }

  private readonly retry = () => this.setState({ failure: null });

  override render() {
    const { failure } = this.state;
    if (failure === null) return this.props.children;
    return <ScreenFailure error={failure.error} retry={this.retry} />;
  }
}

/** A navigator's `screenLayout`: guards each of its screens on its own. */
export function guardedScreenLayout(props: {
  readonly children: ReactNode;
  readonly route: { readonly params?: object | undefined };
}) {
  return <ScreenErrorBoundary resetKey={props.route.params}>{props.children}</ScreenErrorBoundary>;
}

function ScreenFailure(props: { readonly error: unknown; readonly retry: () => void }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const pane = useInspectorPane();
  const message = props.error instanceof Error ? props.error.message : String(props.error);
  return (
    <View
      layout={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}
      style={{ background: theme.screen }}
    >
      <View layout={{ maxWidth: 360, alignItems: "center", gap: 20 }}>
        <Text
          fontSize={20}
          fontWeight="bold"
          color={theme.foreground}
          textAlign="center"
          numberOfLines={0}
        >
          {m(msg("This screen couldn't be displayed"))}
        </Text>
        <Text fontSize={12} color={theme.danger} textAlign="center" numberOfLines={8}>
          {message}
        </Text>
        <View layout={{ alignItems: "center", gap: 8 }}>
          <Button label={m(msg("Try again"))} tone="primary" onPress={props.retry} />
          {pane !== null ? (
            <Button label={m(msg("Close"))} tone="text" onPress={pane.close} />
          ) : navigation.canGoBack() ? (
            <Button label={m(msg("Go back"))} tone="text" onPress={() => navigation.goBack()} />
          ) : null}
        </View>
      </View>
    </View>
  );
}
