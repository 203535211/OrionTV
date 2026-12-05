import React, { useCallback } from "react";
import { View, Text, StyleSheet, Modal, FlatList } from "react-native";
import { StyledButton } from "./StyledButton";
import usePlayerStore from "@/stores/playerStore";

interface SpeedOption {
  rate: number;
  label: string;
}

const SPEED_OPTIONS: SpeedOption[] = [
  { rate: 0.5, label: "0.5x" },
  { rate: 0.75, label: "0.75x" },
  { rate: 1.0, label: "1x" },
  { rate: 1.25, label: "1.25x" },
  { rate: 1.5, label: "1.5x" },
  { rate: 1.75, label: "1.75x" },
  { rate: 2.0, label: "2x" },
];

export const SpeedSelectionModal: React.FC = () => {
  const { showSpeedModal, setShowSpeedModal, playbackRate, setPlaybackRate } = usePlayerStore();

  const onSelectSpeed = useCallback(
    (rate: number) => {
      setPlaybackRate(rate);
      setShowSpeedModal(false);
    },
    [setPlaybackRate, setShowSpeedModal]
  );

  const onClose = useCallback(() => {
    setShowSpeedModal(false);
  }, [setShowSpeedModal]);

  const renderSpeedItem = useCallback(
    ({ item }: { item: SpeedOption }) => (
      <StyledButton
        text={item.label}
        onPress={() => onSelectSpeed(item.rate)}
        isSelected={playbackRate === item.rate}
        hasTVPreferredFocus={playbackRate === item.rate}
        style={styles.speedItem}
        textStyle={styles.speedItemText}
      />
    ),
    [playbackRate, onSelectSpeed]
  );

  const keyExtractor = useCallback((item: SpeedOption) => `speed-${item.rate}`, []);

  return (
    <Modal visible={showSpeedModal} transparent={true} animationType="slide" onRequestClose={onClose}>
      <View style={styles.modalContainer}>
        <View style={styles.modalContent}>
          <Text style={styles.modalTitle}>播放速度</Text>
          <FlatList
            data={SPEED_OPTIONS}
            numColumns={3}
            contentContainerStyle={styles.speedList}
            keyExtractor={keyExtractor}
            renderItem={renderSpeedItem}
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
    width: 500,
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
  speedList: {
    justifyContent: "flex-start",
  },
  speedItem: {
    paddingVertical: 10,
    margin: 4,
    marginLeft: 10,
    marginRight: 8,
    width: "30%",
  },
  speedItemText: {
    fontSize: 16,
  },
});