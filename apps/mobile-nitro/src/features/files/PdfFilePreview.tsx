import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { PdfView } from "../../ui/PdfView.tsx";
import { useTheme } from "../../ui/theme.ts";
import { FilePasswordPrompt } from "./FilePasswordPrompt.tsx";

function pdfInitialPage(url: string): number {
  const hashIndex = url.indexOf("#");
  if (hashIndex === -1) return 1;
  const match = /(?:^|&)page=(\d+)/i.exec(url.slice(hashIndex + 1));
  const parsed = match ? Number.parseInt(match[1] ?? "1", 10) : 1;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

/** Native PDF viewer (PDFKit on iOS, PdfRenderer on Android) with password unlock support. */
export function PdfFilePreview(props: {
  readonly url: string | null;
  /** A new value starts a load that failed or has not finished again; a loaded PDF stays. */
  readonly restartKey?: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [passwordPrompt, setPasswordPrompt] = useState<{ readonly incorrect: boolean } | null>(
    null,
  );
  const [restartKey, setRestartKey] = useState(props.restartKey);
  if (restartKey !== props.restartKey) {
    setRestartKey(props.restartKey);
    if (error !== null || (loading && passwordPrompt === null)) {
      setError(null);
      setLoading(true);
      setAttempt((value) => value + 1);
    }
  }

  if (props.url === null) {
    return (
      <View
        layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12 }}
        style={{ background: theme.card }}
      >
        <ActivityIndicator />
        <Text fontSize={14} color={theme.muted}>
          {m(msg("Loading PDF..."))}
        </Text>
      </View>
    );
  }

  if (error !== null) {
    return (
      <View
        layout={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          gap: 12,
          paddingLeft: 24,
          paddingRight: 24,
        }}
        style={{ background: theme.card }}
      >
        <Text fontSize={16} fontWeight="semibold" color={theme.foreground} textAlign="center">
          {m(msg("Could not load PDF"))}
        </Text>
        <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
          {error}
        </Text>
        <Button
          label={m(msg("Try again"))}
          tone="secondary"
          onPress={() => {
            setError(null);
            setLoading(true);
            setPasswordPrompt(null);
            setAttempt((value) => value + 1);
          }}
        />
      </View>
    );
  }

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.card }}>
      <PdfView
        key={`${props.url}:${attempt}`}
        url={props.url}
        password={password}
        initialPage={pdfInitialPage(props.url)}
        layout={{ flex: 1 }}
        onLoadEnd={() => {
          setLoading(false);
          setPasswordPrompt(null);
        }}
        onPasswordRequired={(incorrect) => {
          setLoading(false);
          setPasswordPrompt({ incorrect });
        }}
        onError={(message) => {
          setLoading(false);
          setError(message || m(msg("The PDF could not be loaded.")));
        }}
        onLinkPress={(href) => {
          if (/^(?:https?|mailto):/i.test(href)) openUrl(href);
        }}
      />
      {passwordPrompt !== null ? (
        <View
          layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
          style={{ background: theme.card }}
        >
          <FilePasswordPrompt
            incorrect={passwordPrompt.incorrect}
            onSubmit={(submitted) => {
              if (submitted === password) {
                setPasswordPrompt({ incorrect: true });
                return;
              }
              setPassword(submitted);
              setPasswordPrompt(null);
              setLoading(true);
            }}
          />
        </View>
      ) : loading ? (
        <View
          layout={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
          }}
          style={{ background: theme.card }}
        >
          <ActivityIndicator />
          <Text fontSize={14} color={theme.muted}>
            {m(msg("Loading PDF..."))}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
