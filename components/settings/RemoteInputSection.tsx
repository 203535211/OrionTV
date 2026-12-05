import React, { useCallback } from "react";
import { View, Switch, StyleSheet, Pressable, Animated, Platform, TouchableOpacity, type HWEvent } from "react-native";
import { useTVEventHandler } from "react-native";
import { ThemedText } from "@/components/ThemedText";
import { StyledButton } from "@/components/StyledButton";
import { SettingsSection } from "./SettingsSection";
import { useSettingsStore } from "@/stores/settingsStore";
import { useRemoteControlStore } from "@/stores/remoteControlStore";
import { remoteControlService } from "@/services/remoteControlService";
import Toast from "react-native-toast-message";
import { useButtonAnimation } from "@/hooks/useAnimation";
import { Colors } from "@/constants/Colors";
import { useResponsiveLayout } from "@/hooks/useResponsiveLayout";

interface RemoteInputSectionProps {
  onChanged: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onPress?: () => void;
}

export const RemoteInputSection: React.FC<RemoteInputSectionProps> = ({ onChanged, onFocus, onBlur, onPress }) => {
  const { remoteInputEnabled, setRemoteInputEnabled } = useSettingsStore();
  const { isServerRunning, serverUrl, error } = useRemoteControlStore();
  const [isFocused, setIsFocused] = React.useState(false);
  const animationStyle = useButtonAnimation(isFocused, 1.2);
  const deviceType = useResponsiveLayout().deviceType;
  // 重置按钮是否获得焦点：获得焦点时遥控器 select 只触发按钮，不触发下方开关切换。
  const [isResetFocused, setIsResetFocused] = React.useState(false);
  const [resetting, setResetting] = React.useState(false);

  const handleToggle = useCallback(
    (enabled: boolean) => {
      setRemoteInputEnabled(enabled);
      onChanged();
    },
    [setRemoteInputEnabled, onChanged]
  );

  const handleSectionFocus = () => {
    setIsFocused(true);
    onFocus?.();
  };

  const handleSectionBlur = () => {
    setIsFocused(false);
    onBlur?.();
  };

  const handlePress = () => {
    handleToggle(!remoteInputEnabled);
  }

  // 重置遥控配对码：旧配对码立即失效，已配对的手机需重新扫码配对。
  const handleResetToken = useCallback(async () => {
    if (resetting) return;
    setResetting(true);
    try {
      await remoteControlService.regenerateToken();
      Toast.show({
        type: "success",
        text1: "遥控配对码已重置",
        text2: "旧配对码已失效，请重新扫码配对",
        visibilityTime: 3000,
      });
    } catch {
      Toast.show({
        type: "error",
        text1: "重置失败，请重试",
        visibilityTime: 3000,
      });
    } finally {
      setResetting(false);
    }
  }, [resetting]);

  // TV遥控器事件处理
  const handleTVEvent = React.useCallback(
    (event: HWEvent) => {
      // 重置按钮获得焦点时，select 只触发按钮本身，不切换开关
      if (isFocused && !isResetFocused && event.eventType === "select") {
        handleToggle(!remoteInputEnabled);
      }
    },
    [isFocused, isResetFocused, remoteInputEnabled, handleToggle]
  );

  useTVEventHandler(handleTVEvent);

  return (
    <SettingsSection focusable onFocus={handleSectionFocus} onBlur={handleSectionBlur}
      {...Platform.isTV || deviceType !== 'tv' ? undefined : { onPress: handlePress }}
    >
      <Pressable style={styles.settingItem} onFocus={handleSectionFocus} onBlur={handleSectionBlur}>
        <View style={styles.settingInfo}>
          <ThemedText style={styles.settingName}>启用远程输入</ThemedText>
        </View>
        <Animated.View style={animationStyle}>
          { Platform.OS === 'ios' && Platform.isTV ? (
            <TouchableOpacity
              activeOpacity={0.8}
              onPress={() => handlePress()}
              style={styles.statusLabel}
            >
              <ThemedText style={styles.statusValue}>{remoteInputEnabled ? '已启用' : '已禁用'}</ThemedText>
            </TouchableOpacity>
          ) : (
            <Switch
              value={remoteInputEnabled}
              onValueChange={() => { }} // 禁用Switch的直接交互
              trackColor={{ false: "#767577", true: Colors.dark.primary }}
              thumbColor={remoteInputEnabled ? "#ffffff" : "#f4f3f4"}
              pointerEvents="none"
            />
          )
          }
        </Animated.View>
      </Pressable>

      {remoteInputEnabled && (
        <View style={styles.statusContainer}>
          <View style={styles.statusItem}>
            <ThemedText style={styles.statusLabel}>服务状态：</ThemedText>
            <ThemedText style={[styles.statusValue, { color: isServerRunning ? Colors.dark.primary : "#FF6B6B" }]}>
              {isServerRunning ? "运行中" : "已停止"}
            </ThemedText>
          </View>

          {serverUrl && (
            <View style={styles.statusItem}>
              <ThemedText style={styles.statusLabel}>访问地址：</ThemedText>
              <ThemedText style={styles.statusValue}>{serverUrl}</ThemedText>
            </View>
          )}

          {error && (
            <View style={styles.statusItem}>
              <ThemedText style={styles.statusLabel}>错误：</ThemedText>
              <ThemedText style={[styles.statusValue, { color: "#FF6B6B" }]}>{error}</ThemedText>
            </View>
          )}

          <View style={styles.actionButtons}>
            <StyledButton
              onPress={handleResetToken}
              onFocus={() => setIsResetFocused(true)}
              onBlur={() => setIsResetFocused(false)}
              disabled={resetting}
              style={styles.actionButton}
              text={resetting ? "重置中…" : "重置遥控配对码"}
            />
          </View>
          <ThemedText style={styles.settingDescription}>
            重置后旧配对码立即失效，需重新扫码配对。
          </ThemedText>
        </View>
      )}
    </SettingsSection>
  );
};

const styles = StyleSheet.create({
  settingItem: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 12,
  },
  settingInfo: {
    flex: 1,
  },
  settingName: {
    fontSize: 16,
    fontWeight: "bold",
    marginBottom: 4,
  },
  settingDescription: {
    fontSize: 14,
    color: "#888",
  },
  statusContainer: {
    marginTop: 16,
    padding: 16,
    backgroundColor: "#2a2a2c",
    borderRadius: 8,
  },
  statusItem: {
    flexDirection: "row",
    marginBottom: 8,
  },
  statusLabel: {
    fontSize: 14,
    color: "#ccc",
    minWidth: 80,
  },
  statusValue: {
    fontSize: 14,
    flex: 1,
  },
  actionButtons: {
    flexDirection: "row",
    gap: 12,
    marginTop: 12,
  },
  actionButton: {
    flex: 1,
  },
});
