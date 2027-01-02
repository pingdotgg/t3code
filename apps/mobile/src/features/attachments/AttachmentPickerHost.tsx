import { useEffect, useRef, useSyncExternalStore } from "react";
import { Modal, Platform, Pressable, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";

import {
  isAttachmentPickerNativeAvailable,
  usePreloadRecentPhotos,
} from "../../native/attachmentPicker";
import { PhotoSheet } from "./PhotoSheet";
import { SourceSheet } from "./SourceSheet";
import {
  closeAttachmentSheet,
  notifyAttachmentSheetDismissed,
  readAttachmentSheetRequest,
  readAttachmentSheetSnapshot,
  registerAttachmentSheetHost,
  subscribeAttachmentSheet,
  type AttachmentSheetRequest,
} from "./attachmentSheetStore";
import { useAttachmentSession } from "./useAttachmentSession";

function SheetContent(props: {
  readonly request: AttachmentSheetRequest;
  readonly isOpen: boolean;
}) {
  const session = useAttachmentSession(props.request, props.isOpen, {
    keepCapturedInFeed: Platform.OS === "ios",
  });
  return Platform.OS === "ios" ? (
    <PhotoSheet session={session} />
  ) : (
    <SourceSheet session={session} />
  );
}

function AttachmentPickerFrame() {
  const { request, shown } = useSyncExternalStore(
    subscribeAttachmentSheet,
    readAttachmentSheetSnapshot,
    readAttachmentSheetSnapshot,
  );
  const isOpen = request !== null;
  const activeRequest = request ?? shown;
  const shownIdRef = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the global sheet host once for its lifetime
  useEffect(registerAttachmentSheetHost, []);
  usePreloadRecentPhotos();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- settles pending sheet if native modal presentation is rejected while another modal is presented
  useEffect(() => {
    if (request === null) return undefined;
    const requestId = request.id;
    const timer = setTimeout(() => {
      if (shownIdRef.current !== requestId && readAttachmentSheetRequest()?.id === requestId) {
        notifyAttachmentSheetDismissed();
      }
    }, 1500);
    return () => clearTimeout(timer);
  }, [request]);

  const handleClose = () => {
    const current = readAttachmentSheetRequest();
    if (current) closeAttachmentSheet(current.id);
  };

  const handleShow = () => {
    if (activeRequest) shownIdRef.current = activeRequest.id;
  };

  const handleDismiss = () => {
    shownIdRef.current = null;
    notifyAttachmentSheetDismissed();
  };

  if (Platform.OS !== "ios") {
    return (
      <Modal
        visible={isOpen}
        transparent
        animationType="slide"
        statusBarTranslucent
        onShow={handleShow}
        onRequestClose={handleClose}
        onDismiss={handleDismiss}
      >
        <SafeAreaProvider style={{ flex: 1 }}>
          <View className="flex-1 justify-end bg-black/40">
            <Pressable className="flex-1" onPress={handleClose} />
            <View className="overflow-hidden rounded-t-[24px] bg-sheet">
              {activeRequest ? (
                <SheetContent key={activeRequest.id} request={activeRequest} isOpen={isOpen} />
              ) : null}
            </View>
          </View>
        </SafeAreaProvider>
      </Modal>
    );
  }

  return (
    <Modal
      visible={isOpen}
      presentationStyle="formSheet"
      animationType="slide"
      allowSwipeDismissal
      onShow={handleShow}
      onRequestClose={handleClose}
      onDismiss={handleDismiss}
    >
      <SafeAreaProvider style={{ flex: 1 }}>
        {activeRequest ? (
          <SheetContent key={activeRequest.id} request={activeRequest} isOpen={isOpen} />
        ) : null}
      </SafeAreaProvider>
    </Modal>
  );
}

/** Persistent host mounted once at app root; renders nothing in builds without the native module. */
export function AttachmentPickerHost() {
  return isAttachmentPickerNativeAvailable() ? <AttachmentPickerFrame /> : null;
}
