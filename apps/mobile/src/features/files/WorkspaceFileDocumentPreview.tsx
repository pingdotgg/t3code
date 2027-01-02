import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { EmptyState } from "../../components/ui/EmptyState";
import { FilePreviewModal } from "../../components/ui/FilePreviewModal";
import { nativeViewerErrorMessage } from "../../lib/attachmentDownload";
import { FilePreviewLoading } from "./FilePreviewFeedback";

/**
 * A file only the system viewer can show. It opens at once, and this page stays behind it because
 * a split keeps the file as its detail after the viewer closes.
 */
export function WorkspaceFileDocumentPreview(props: {
  readonly name: string;
  readonly mimeType: string;
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [open, setOpen] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { name, mimeType, environmentId, resource } = props;
  return (
    <>
      {open ? (
        <FilePreviewLoading message={gt`Opening in file viewer...`} />
      ) : (
        <View className="flex-1 items-center justify-center bg-sheet px-6">
          <EmptyState
            title={error === null ? name : gt`Could not open document`}
            detail={error ?? gt`This file opens in the file viewer.`}
            actionLabel={
              error === null ? gt({ context: "verb, opens a file" })`Open` : gt`Try again`
            }
            onAction={() => {
              setError(null);
              setOpen(true);
            }}
          />
        </View>
      )}
      <FilePreviewModal
        source={open ? { kind: "document", name, mimeType, environmentId, resource } : null}
        onRequestClose={() => setOpen(false)}
        onOpenError={(cause) => setError(nativeViewerErrorMessage(cause, messages))}
      />
    </>
  );
}
