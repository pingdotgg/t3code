import { SheetHeader } from "../../../components/ui/SheetHeader";
import { useNavigation } from "@react-navigation/native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { tryOpenExternalUrl } from "../../../lib/openExternalUrl";
import { WebView } from "react-native-webview";

import { Button } from "../../../components/ui/Button";
import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../../components/ui/AppText";
import { LoadingStrip } from "../../../components/ui/LoadingStrip";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { isLegalDocumentUrl } from "../lib/legal-document-url";
import { useUiTranslation } from "../../../lib/useUiTranslation";
import { webViewDecelerationRate } from "../../../lib/webViewDecelerationRate";

interface SettingsLegalDocumentRouteScreenProps {
  readonly documentName: string;
  readonly documentUrl: string;
}

export function SettingsLegalDocumentRouteScreen({
  documentName,
  documentUrl,
}: SettingsLegalDocumentRouteScreenProps) {
  const t = useUiTranslation();
  const [reloadKey, setReloadKey] = useState(0);
  const [loadProgress, setLoadProgress] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [externalUrl, setExternalUrl] = useState(documentUrl);
  const navigation = useNavigation();
  const safeExternalUrl = isLegalDocumentUrl(externalUrl) ? externalUrl : documentUrl;
  const headerOptions = (
    <SheetHeader
      title={t(documentName)}
      accessibilityLabel={t("Close legal document")}
      onClose={() => navigation.goBack()}
      actions={[
        {
          accessibilityLabel: t("Open legal documents in external browser"),
          icon: "safari",
          onPress: () => void tryOpenExternalUrl(safeExternalUrl),
        },
      ]}
    />
  );

  const openExternalUrl = (url: string) => {
    void tryOpenExternalUrl(url);
  };
  if (loadError) {
    return (
      <View className="flex-1 bg-sheet">
        {headerOptions}
        <View className="flex-1 items-center justify-center gap-4 px-8">
          <SymbolView
            name="exclamationmark.triangle"
            size={32}
            tintColorClassName={"accent-icon"}
            type="monochrome"
            weight="regular"
          />
          <View className="items-center gap-2">
            <Text className="text-center font-t3-bold text-lg text-foreground">
              {t("Couldn't load {document}", { document: t(documentName) })}
            </Text>
            <Text selectable className="text-center text-sm leading-normal text-foreground-muted">
              {loadError}
            </Text>
          </View>
          <View className="w-full max-w-[320px] gap-2">
            <Button
              label={t("Try Again")}
              tone="contrast"
              fullWidth
              onPress={() => {
                setLoadError(null);
                setReloadKey((value) => value + 1);
              }}
            />
            <Pressable
              accessibilityRole="link"
              onPress={() => openExternalUrl(documentUrl)}
              className="items-center rounded-xl px-4 py-3 active:bg-foreground/5"
            >
              <Text className="font-t3-medium text-base text-foreground-muted">
                {t("Open in Browser")}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    );
  }

  return (
    <View className="relative flex-1 bg-sheet">
      {headerOptions}
      {loadProgress > 0 && loadProgress < 1 ? <LoadingStrip progress={loadProgress} /> : null}
      <WebView
        key={reloadKey}
        source={{ uri: documentUrl }}
        contentInsetAdjustmentBehavior="automatic"
        originWhitelist={["http://*", "https://*", "mailto:*"]}
        cacheEnabled={false}
        cacheMode="LOAD_NO_CACHE"
        allowsBackForwardNavigationGestures
        decelerationRate={webViewDecelerationRate}
        domStorageEnabled={false}
        incognito
        javaScriptEnabled={false}
        setSupportMultipleWindows={false}
        sharedCookiesEnabled={false}
        thirdPartyCookiesEnabled={false}
        startInLoadingState
        onShouldStartLoadWithRequest={(request) => {
          if (isLegalDocumentUrl(request.url)) return true;

          openExternalUrl(request.url);
          return false;
        }}
        onLoadProgress={(event) => {
          setLoadProgress(event.nativeEvent.progress);
        }}
        onLoadStart={() => {
          setLoadProgress(0.05);
          setLoadError(null);
        }}
        onLoadEnd={(event) => {
          if (isLegalDocumentUrl(event.nativeEvent.url)) {
            setExternalUrl(event.nativeEvent.url);
          }
          setLoadProgress(0);
        }}
        onError={(event) => {
          setLoadProgress(0);
          setLoadError(event.nativeEvent.description || t("The page could not be loaded."));
        }}
        onHttpError={(event) => {
          if (!isLegalDocumentUrl(event.nativeEvent.url)) return;
          setLoadProgress(0);
          setLoadError(
            t("The server returned status {status}.", { status: event.nativeEvent.statusCode }),
          );
        }}
        renderLoading={() => (
          <View className="absolute inset-0 items-center justify-center bg-sheet">
            <AppActivityIndicator />
          </View>
        )}
        style={{ flex: 1, backgroundColor: "transparent" }}
      />
    </View>
  );
}
