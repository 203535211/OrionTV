import React, { useCallback } from "react";
import { View, Text, StyleSheet, Modal, FlatList } from "react-native";
import { StyledButton } from "./StyledButton";
import useDetailStore from "@/stores/detailStore";
import usePlayerStore from "@/stores/playerStore";
import Logger from '@/utils/Logger';

const logger = Logger.withTag('SourceSelectionModal');

export const SourceSelectionModal: React.FC = () => {
  const { showSourceModal, setShowSourceModal, loadVideo, currentEpisodeIndex } = usePlayerStore();
  const { searchResults, detail, setDetail } = useDetailStore();

  const onSelectSource = useCallback(
    (index: number) => {
      logger.debug("onSelectSource", index, searchResults[index].source, detail?.source);
      if (searchResults[index].source !== detail?.source) {
        const newDetail = searchResults[index];
        setDetail(newDetail);

        // Reload the video with the new source, preserving current position
        // 播放进度每次变化都会变，用 getState 现取，避免回调引用随进度失效
        const currentStatus = usePlayerStore.getState().status;
        const currentPosition = currentStatus?.isLoaded ? currentStatus.positionMillis : undefined;
        loadVideo({
          source: newDetail.source,
          id: newDetail.id.toString(),
          episodeIndex: currentEpisodeIndex,
          title: newDetail.title,
          position: currentPosition,
        });
      }
      setShowSourceModal(false);
    },
    [searchResults, detail, setDetail, loadVideo, currentEpisodeIndex, setShowSourceModal]
  );

  const onClose = useCallback(() => {
    setShowSourceModal(false);
  }, [setShowSourceModal]);

  const renderSourceItem = useCallback(
    ({ item, index }: { item: (typeof searchResults)[number]; index: number }) => (
      <StyledButton
        text={item.source_name}
        onPress={() => onSelectSource(index)}
        isSelected={detail?.source === item.source}
        hasTVPreferredFocus={detail?.source === item.source}
        style={styles.sourceItem}
        textStyle={styles.sourceItemText}
      />
    ),
    [onSelectSource, detail?.source]
  );

  const keyExtractor = useCallback(
    (item: (typeof searchResults)[number], index: number) => `source-${item.source}-${index}`,
    []
  );

  return (
    <Modal visible={showSourceModal} transparent={true} animationType="slide" onRequestClose={onClose}>
      <View style={styles.modalContainer}>
        <View style={styles.modalContent}>
          <Text style={styles.modalTitle}>选择播放源</Text>
          <FlatList
            data={searchResults}
            numColumns={3}
            contentContainerStyle={styles.sourceList}
            keyExtractor={keyExtractor}
            renderItem={renderSourceItem}
          />
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  modalContainer: {
    flex: 1,
    flexDirection: "row",
    justifyContent: "flex-end",
    backgroundColor: "transparent",
  },
  modalContent: {
    width: 600,
    height: "100%",
    backgroundColor: "rgba(0, 0, 0, 0.85)",
    padding: 20,
  },
  modalTitle: {
    color: "white",
    marginBottom: 12,
    textAlign: "center",
    fontSize: 18,
    fontWeight: "bold",
  },
  sourceList: {
    justifyContent: "flex-start",
  },
  sourceItem: {
    paddingVertical: 2,
    margin: 4,
    marginLeft: 10,
    marginRight: 8,
    width: "30%",
  },
  sourceItemText: {
    fontSize: 14,
  },
});
