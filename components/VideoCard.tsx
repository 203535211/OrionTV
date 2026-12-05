import React, { useCallback, useEffect, useRef, useState, forwardRef, memo } from "react";
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Pressable,
  Alert,
  Animated,
  Platform,
} from "react-native";
import { Image } from "expo-image";
import { useRouter } from "expo-router";
import { Star, Play } from "lucide-react-native";
import { PlayRecordManager } from "@/services/storage";
import { API } from "@/services/api";
import { ThemedText } from "@/components/ThemedText";
import { Colors } from "@/constants/Colors";
import { useResponsiveLayout, DeviceType } from "@/hooks/useResponsiveLayout";
import { DeviceUtils } from "@/utils/DeviceUtils";
import Logger from "@/utils/Logger";

const logger = Logger.withTag("VideoCard");

export interface VideoCardProps extends React.ComponentProps<typeof TouchableOpacity> {
  id: string;
  source: string;
  title: string;
  poster: string;
  year?: string;
  rate?: string;
  sourceName?: string;
  progress?: number; // 播放进度，0-1之间的小数
  playTime?: number; // 播放时间，单位毫秒
  episodeIndex?: number; // 剧集索引
  totalEpisodes?: number; // 总集数（调用方传入，三端均未使用，保留在接口中以兼容调用方）
  onFocus?: () => void;
  onRecordDeleted?: () => void; // 删除观看记录后的回调
  api: API;
}

// TV 端固定卡片尺寸（原 VideoCard.tv.tsx 的常量，useResponsiveLayout 的 TV 端也是同值）
const TV_CARD_WIDTH = 160;
const TV_CARD_HEIGHT = 240;
// 海报模糊占位（中性灰 blurhash），图片加载前不白闪
const POSTER_PLACEHOLDER = "L6PZfSi_.AyE_3t7t7R**0o#DgR4";

/**
 * TV 焦点逻辑（独立 hook，不与其他端耦合）
 * 原 VideoCard.tv.tsx 的焦点放大 + 焦点环行为原样保留：
 * 聚焦时 scale 放大到 1.05 并显示焦点环，失焦时恢复 1.0，同时回调 onFocus。
 */
function useTvFocus(scale: Animated.Value, onFocus?: () => void) {
  const [isFocused, setIsFocused] = useState(false);

  const handleFocus = useCallback(() => {
    setIsFocused(true);
    Animated.spring(scale, {
      toValue: 1.05,
      damping: 15,
      stiffness: 200,
      useNativeDriver: true,
    }).start();
    onFocus?.();
  }, [scale, onFocus]);

  const handleBlur = useCallback(() => {
    setIsFocused(false);
    Animated.spring(scale, {
      toValue: 1.0,
      useNativeDriver: true,
    }).start();
  }, [scale]);

  return { isFocused, handleFocus, handleBlur };
}

/** 各端交互配置（原三份实现逐项核对后的取值） */
interface DeviceInteractionConfig {
  fadeDelayMax: number; // 入场淡入随机延迟上限（毫秒）
  delayLongPress: number; // 长按删除记录的触发时长（毫秒）
  activeOpacity: number; // 触摸端按压透明度（TV 端用 Pressable，不用此值）
  ratingIconSize: number; // 评分星星尺寸
  continueIconSize: number; // “继续观看”角标里的播放图标尺寸
}

const INTERACTION_CONFIG: Record<DeviceType, DeviceInteractionConfig> = {
  mobile: {
    fadeDelayMax: 100,
    delayLongPress: 800,
    activeOpacity: 0.8,
    ratingIconSize: 10,
    continueIconSize: 12,
  },
  tablet: {
    fadeDelayMax: 150,
    delayLongPress: 900,
    activeOpacity: 1,
    ratingIconSize: 12,
    continueIconSize: 16,
  },
  tv: {
    fadeDelayMax: 200,
    delayLongPress: 1000,
    activeOpacity: 1,
    ratingIconSize: 12,
    continueIconSize: 16,
  },
};

/**
 * 合并后的单一 VideoCard（原 VideoCard.mobile / .tablet / .tv /
 * ResponsiveVideoCard 四份实现合并于此）
 *
 * 数据处理、图片、角标、点击行为只写一份；设备差异收敛为样式变量与交互配置。
 * 各端逐项核对过的差异（均原样保留）：
 * - 入场淡入：手机 300ms、平板 400ms、TV 固定 400ms（TV 不走 DeviceUtils 的 1.2 倍速，
 *   否则会变成 480ms）；随机延迟上限手机 100、平板 150、TV 200。
 * - 长按时长：手机 800ms、平板 900ms、TV 1000ms；长按仅对有播放进度的记录生效。
 * - “继续”角标：手机常驻左上角“继续”；平板仅按压时在遮罩里显示“继续观看”；
 *   TV 仅聚焦时在焦点环里显示“继续观看”。
 * - 标题行数：手机/平板 2 行，TV 1 行；继续观看文案手机为“第 X 集 45%”，
 *   平板/TV 为“第 X 集 已观看 45%”。
 * - 集数口径：手机/平板用 episodeIndex + 1，TV 端原文案直接用 episodeIndex（不 +1），
 *   此处原样保留该差异（疑似 TV 端差一集，建议后续由产品确认后统一）。
 * - 年份/来源角标位置：手机在卡片底部（年份 bottom 24、来源 bottom 6），
 *   平板/TV 在卡片顶部（top 8）；平板/TV 的年份与评分同在右上角（原实现即重叠，
 *   后渲染的年份在上层），此处原样保留。
 * - TV 端长按删除无 onRecordDeleted 回调时回退到 router.replace("/")（仅 TV 端有此分支）。
 * - TV 端用 Pressable（焦点走位 + android_ripple），手机/平板用 TouchableOpacity。
 */
// 列表项高频渲染：包 memo，父列表重渲染时 props 不变则跳过本卡片重渲染；
// 调用方传入的 api 为模块单例、onRecordDeleted 为 zustand 稳定 action，引用稳定
const VideoCard = memo(
  forwardRef<View, VideoCardProps>((
    {
      id,
      source,
      title,
      poster,
      year,
      rate,
      sourceName,
      progress,
      episodeIndex,
      onFocus,
      onRecordDeleted,
      api,
      playTime = 0,
    }: VideoCardProps,
    ref
  ) => {
    const router = useRouter();
    const { deviceType, cardWidth: layoutCardWidth, cardHeight: layoutCardHeight, spacing } =
      useResponsiveLayout();
    // TV 端卡片尺寸固定为 160x240（与原 TV 实现一致）
    const cardWidth = deviceType === "tv" ? TV_CARD_WIDTH : layoutCardWidth;
    const cardHeight = deviceType === "tv" ? TV_CARD_HEIGHT : layoutCardHeight;
    const config = INTERACTION_CONFIG[deviceType];

    const [fadeAnim] = useState(new Animated.Value(0));
    const [isPressed, setIsPressed] = useState(false); // 仅平板端使用
    const scale = useRef(new Animated.Value(1)).current;
    const { isFocused, handleFocus, handleBlur } = useTvFocus(scale, onFocus);

    const longPressTriggered = useRef(false);

    const handlePress = () => {
      if (longPressTriggered.current) {
        longPressTriggered.current = false;
        return;
      }

      // 有播放进度时直接进播放页，否则进详情页
      if (progress !== undefined && episodeIndex !== undefined) {
        router.push({
          pathname: "/play",
          params: { source, id, episodeIndex: episodeIndex - 1, title, position: playTime * 1000 },
        });
      } else {
        router.push({
          pathname: "/detail",
          params: { source, q: title },
        });
      }
    };

    // 平板端按压缩放（仅平板端使用）
    const handlePressIn = useCallback(() => {
      setIsPressed(true);
      Animated.spring(scale, {
        toValue: 0.96,
        damping: 15,
        stiffness: 300,
        useNativeDriver: true,
      }).start();
    }, [scale]);

    const handlePressOut = useCallback(() => {
      setIsPressed(false);
      Animated.spring(scale, {
        toValue: 1.0,
        damping: 15,
        stiffness: 300,
        useNativeDriver: true,
      }).start();
    }, [scale]);

    useEffect(() => {
      // TV 端固定 400ms；手机/平板走 DeviceUtils（手机 300ms、平板 400ms）
      const fadeDuration =
        deviceType === "tv"
          ? 400
          : DeviceUtils.getAnimationDuration(deviceType === "mobile" ? 300 : 400);
      Animated.timing(fadeAnim, {
        toValue: 1,
        duration: fadeDuration,
        delay: Math.random() * config.fadeDelayMax,
        useNativeDriver: true,
      }).start();
    }, [fadeAnim, deviceType, config.fadeDelayMax]);

    const handleLongPress = () => {
      // 仅允许长按删除有播放进度的记录
      if (progress === undefined) return;

      longPressTriggered.current = true;

      Alert.alert("删除观看记录", `确定要删除"${title}"的观看记录吗？`, [
        {
          text: "取消",
          style: "cancel",
        },
        {
          text: "删除",
          style: "destructive",
          onPress: async () => {
            try {
              await PlayRecordManager.remove(source, id);
              if (onRecordDeleted) {
                onRecordDeleted();
              }
              // TV 端：无回调时用导航刷新作为备选方案（仅 TV 端有此分支）
              else if (deviceType === "tv" && router.canGoBack()) {
                router.replace("/");
              }
            } catch (error) {
              logger.info("Failed to delete play record:", error);
              Alert.alert("错误", "删除观看记录失败，请重试");
            }
          },
        },
      ]);
    };

    // 是否是继续观看的视频
    const isContinueWatching = progress !== undefined && progress > 0 && progress < 1;
    const progressPercent = Math.round((progress || 0) * 100);
    // 集数文案：手机/平板 episodeIndex + 1，TV 端直接用 episodeIndex（原样保留该差异）；
    // episodeIndex 未传入时只显示百分比（原实现会显示“第 NaN 集”）
    const episodeLabel =
      episodeIndex === undefined
        ? ""
        : deviceType === "tv"
          ? `第${episodeIndex}集 `
          : `第${episodeIndex + 1}集 `;
    const continueLabel =
      deviceType === "mobile"
        ? `${episodeLabel}${progressPercent}%`
        : `${episodeLabel}已观看 ${progressPercent}%`;

    const animatedStyle = {
      transform: [{ scale }],
    };

    const styles = createStyles(deviceType, cardWidth, cardHeight, spacing);

    // 卡片内部（图片 + 全部角标）只写一份，手机/平板/TV 共用
    const cardInner = (
      <>
        <View style={[styles.card, deviceType === "tablet" && isPressed && styles.cardPressed]}>
          <Image
            source={{ uri: api.getImageProxyUrl(poster) }}
            style={styles.poster}
            cachePolicy="memory-disk"
            placeholder={POSTER_PLACEHOLDER}
            contentFit="cover"
            transition={200}
          />

          {/* 手机端：常驻左上角“继续”角标 */}
          {deviceType === "mobile" && isContinueWatching && (
            <View style={styles.continueWatchingBadge}>
              <Play size={config.continueIconSize} color="#ffffff" fill="#ffffff" />
              <Text style={styles.continueWatchingText}>继续</Text>
            </View>
          )}

          {/* 平板端：按压时显示遮罩，遮罩里放“继续观看”角标 */}
          {deviceType === "tablet" && isPressed && (
            <View style={styles.pressOverlay}>
              {isContinueWatching && (
                <View style={styles.overlayContinueBadge}>
                  <Play size={config.continueIconSize} color="#ffffff" fill="#ffffff" />
                  <Text style={styles.overlayContinueText}>继续观看</Text>
                </View>
              )}
            </View>
          )}

          {/* TV 端：聚焦时显示焦点环，环里放“继续观看”角标 */}
          {deviceType === "tv" && isFocused && (
            <View style={styles.focusOverlay}>
              {isContinueWatching && (
                <View style={styles.overlayContinueBadge}>
                  <Play size={config.continueIconSize} color="#ffffff" fill="#ffffff" />
                  <ThemedText style={styles.overlayContinueText}>继续观看</ThemedText>
                </View>
              )}
            </View>
          )}

          {/* 进度条 */}
          {isContinueWatching && (
            <View style={styles.progressContainer}>
              <View style={[styles.progressBar, { width: `${(progress || 0) * 100}%` }]} />
            </View>
          )}

          {/* 评分 */}
          {rate && (
            <View style={styles.ratingContainer}>
              <Star size={config.ratingIconSize} color="#FFD700" fill="#FFD700" />
              <Text style={styles.ratingText}>{rate}</Text>
            </View>
          )}

          {/* 年份 */}
          {year && (
            <View style={styles.yearBadge}>
              <Text style={styles.badgeText}>{year}</Text>
            </View>
          )}

          {/* 来源 */}
          {sourceName && (
            <View style={styles.sourceNameBadge}>
              <Text style={styles.badgeText}>{sourceName}</Text>
            </View>
          )}
        </View>

        <View style={styles.infoContainer}>
          {/* TV 端标题无额外样式（原实现即如此），手机/平板用各自字号行高 */}
          <ThemedText
            numberOfLines={deviceType === "tv" ? 1 : 2}
            style={deviceType === "tv" ? undefined : styles.title}
          >
            {title}
          </ThemedText>
          {isContinueWatching &&
            (deviceType === "mobile" ? (
              <ThemedText style={styles.continueLabel} numberOfLines={1}>
                {continueLabel}
              </ThemedText>
            ) : (
              <View style={styles.infoRow}>
                <ThemedText style={styles.continueLabel}>{continueLabel}</ThemedText>
              </View>
            ))}
        </View>
      </>
    );

    return (
      <Animated.View style={[styles.wrapper, animatedStyle, { opacity: fadeAnim }]} ref={ref}>
        {deviceType === "tv" ? (
          <Pressable
            android_ripple={
              Platform.isTV || deviceType !== "tv"
                ? { color: "transparent" }
                : { color: Colors.dark.link }
            }
            onPress={handlePress}
            onLongPress={handleLongPress}
            onFocus={handleFocus}
            onBlur={handleBlur}
            style={({ pressed }) => [
              styles.tvPressable,
              {
                zIndex: pressed ? 999 : 1, // 确保按下时有最高优先级
              },
            ]}
            delayLongPress={config.delayLongPress}
          >
            {cardInner}
          </Pressable>
        ) : (
          <TouchableOpacity
            onPress={handlePress}
            onPressIn={deviceType === "tablet" ? handlePressIn : undefined}
            onPressOut={deviceType === "tablet" ? handlePressOut : undefined}
            onLongPress={handleLongPress}
            style={styles.pressable}
            activeOpacity={config.activeOpacity}
            delayLongPress={config.delayLongPress}
          >
            {cardInner}
          </TouchableOpacity>
        )}
      </Animated.View>
    );
  })
);

VideoCard.displayName = "VideoCard";

export default VideoCard;

/** 各端样式变量：尺寸、间距、圆角、角标位置等差异收敛于此 */
const createStyles = (
  deviceType: DeviceType,
  cardWidth: number,
  cardHeight: number,
  spacing: number
) => {
  const isMobile = deviceType === "mobile";
  const isTablet = deviceType === "tablet";
  const isTv = deviceType === "tv";

  return StyleSheet.create({
    wrapper: isMobile
      ? {
          width: cardWidth,
          marginBottom: spacing,
        }
      : isTablet
        ? {
            width: cardWidth,
            marginHorizontal: spacing / 2,
            marginBottom: spacing,
          }
        : {
            marginHorizontal: 8,
          },
    pressable: {
      alignItems: isMobile ? "flex-start" : "center",
    },
    tvPressable: {
      width: TV_CARD_WIDTH + 20,
      height: TV_CARD_HEIGHT + 60,
      justifyContent: "center",
      alignItems: "center",
      overflow: "visible",
    },
    card: {
      width: cardWidth,
      height: cardHeight,
      borderRadius: isTablet ? 10 : 8,
      backgroundColor: "#222",
      overflow: "hidden",
      ...(isTv ? { marginTop: 10 } : null),
    },
    cardPressed: {
      borderColor: Colors.dark.primary,
      borderWidth: 2,
    },
    poster: {
      width: "100%",
      height: "100%",
    },
    focusOverlay: {
      ...StyleSheet.absoluteFillObject,
      backgroundColor: "rgba(0,0,0,0.3)",
      borderColor: Colors.dark.primary,
      borderWidth: 2,
      borderRadius: 8,
      justifyContent: "center",
      alignItems: "center",
    },
    pressOverlay: {
      ...StyleSheet.absoluteFillObject,
      backgroundColor: "rgba(0,0,0,0.4)",
      justifyContent: "center",
      alignItems: "center",
      borderRadius: 10,
    },
    progressContainer: {
      position: "absolute",
      bottom: 0,
      left: 0,
      right: 0,
      height: isMobile ? 3 : 4,
      backgroundColor: isMobile ? "rgba(0, 0, 0, 0.6)" : "rgba(0, 0, 0, 0.8)",
    },
    progressBar: {
      height: isMobile ? 3 : 4,
      backgroundColor: Colors.dark.primary,
    },
    continueWatchingBadge: {
      position: "absolute",
      top: 6,
      left: 6,
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: Colors.dark.primary,
      paddingHorizontal: 6,
      paddingVertical: 3,
      borderRadius: 4,
    },
    continueWatchingText: {
      color: "white",
      marginLeft: 3,
      fontSize: 10,
      fontWeight: "bold",
    },
    overlayContinueBadge: {
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: Colors.dark.primary,
      paddingHorizontal: isTablet ? 12 : 10,
      paddingVertical: isTablet ? 6 : 5,
      borderRadius: isTablet ? 6 : 5,
    },
    overlayContinueText: {
      color: "white",
      marginLeft: isTablet ? 6 : 5,
      fontSize: isTablet ? 14 : 12,
      fontWeight: "bold",
    },
    ratingContainer: {
      position: "absolute",
      top: isMobile ? 6 : 8,
      right: isMobile ? 6 : 8,
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: "rgba(0, 0, 0, 0.7)",
      borderRadius: isMobile ? 4 : 6,
      paddingHorizontal: isMobile ? 4 : 6,
      paddingVertical: isMobile ? 2 : 3,
    },
    ratingText: {
      color: "#FFD700",
      fontSize: isMobile ? 10 : isTablet ? 11 : 12,
      fontWeight: "bold",
      marginLeft: isMobile ? 2 : isTablet ? 3 : 4,
    },
    yearBadge: {
      position: "absolute",
      // 手机端在卡片底部，平板/TV 端在卡片顶部右上角（原实现即如此）
      ...(isMobile
        ? { bottom: 24, right: 6 }
        : { top: 8, right: 8 }),
      backgroundColor: "rgba(0, 0, 0, 0.7)",
      borderRadius: isMobile ? 4 : 6,
      paddingHorizontal: isMobile ? 4 : 6,
      paddingVertical: isMobile ? 2 : 3,
    },
    sourceNameBadge: {
      position: "absolute",
      // 手机端在卡片底部左下角，平板/TV 端在卡片顶部左上角（原实现即如此）
      ...(isMobile
        ? { bottom: 6, left: 6 }
        : { top: 8, left: 8 }),
      backgroundColor: "rgba(0, 0, 0, 0.7)",
      borderRadius: isMobile ? 4 : 6,
      paddingHorizontal: isMobile ? 4 : 6,
      paddingVertical: isMobile ? 2 : 3,
    },
    badgeText: {
      color: "white",
      fontSize: isMobile ? 9 : isTablet ? 11 : 12,
      fontWeight: isMobile ? "500" : "bold",
    },
    infoContainer: {
      width: cardWidth,
      marginTop: isMobile ? 6 : 8,
      paddingHorizontal: isMobile ? 2 : 4,
      ...(isTv ? { marginBottom: 16 } : null),
    },
    infoRow: {
      flexDirection: "row",
      justifyContent: "space-between",
      width: "100%",
      ...(isTablet ? { marginTop: 2 } : null),
    },
    title: {
      fontSize: isMobile ? 13 : 15,
      lineHeight: isMobile ? 16 : 18,
      ...(isMobile ? { marginBottom: 2 } : null),
    },
    continueLabel: {
      color: Colors.dark.primary,
      fontSize: isMobile ? 11 : 12,
    },
  });
};
