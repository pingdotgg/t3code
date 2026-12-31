import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { WebView } from "react-native-webview";

import { FilePreviewLoading, FilePreviewNotice } from "../features/files/FilePreviewFeedback";
import { webViewDecelerationRate } from "../lib/webViewDecelerationRate";

export interface PdfPreviewProps {
  readonly uri: string;
  /** Mints a fresh URL for Retry, since a reconnect can move the environment to a new address. */
  readonly refreshUri?: () => Promise<string | null>;
  /** Android: replaces the error when the URL serves something else, such as a web page. */
  readonly onNotPdf?: (error: unknown) => void;
  /** Hands Retry to the owner, which re-mints the file's URL and remounts the preview. */
  readonly onRetry?: () => void;
}

export function PdfPreview(props: PdfPreviewProps) {
  const gt = useGT();
  const [error, setError] = useState<string | null>(null);
  return (
    <View className="flex-1 bg-card">
      {error ? <FilePreviewNotice title={gt`Could not load PDF`}>{error}</FilePreviewNotice> : null}
      <WebView
        source={{ uri: props.uri }}
        originWhitelist={["*"]}
        automaticallyAdjustContentInsets={false}
        decelerationRate={webViewDecelerationRate}
        contentInsetAdjustmentBehavior="never"
        startInLoadingState
        onError={(event) =>
          setError(event.nativeEvent.description || gt`The PDF could not be loaded.`)
        }
        onHttpError={(event) =>
          setError(gt`The server returned HTTP ${{ statusCode: event.nativeEvent.statusCode }}.`)
        }
        renderLoading={() => <FilePreviewLoading message={gt`Loading PDF...`} background="card" />}
        style={{ flex: 1, backgroundColor: "transparent" }}
      />
    </View>
  );
}
