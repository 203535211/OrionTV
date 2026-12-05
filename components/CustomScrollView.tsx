import React, { useCallback, useMemo, useRef, useState, useEffect } from "react";
import { View, StyleSheet, FlatList, ActivityIndicator, TouchableOpacity, BackHandler, NativeScrollEvent } from "react-native";
import { ThemedText } from "@/components/ThemedText";
import { useResponsiveLayout } from "@/hooks/useResponsiveLayout";
import { getCommonResponsiveStyles } from "@/utils/ResponsiveStyles";

// 列表项需提供的字段：keyExtractor 按 source+id、key、title 依次取 key
export interface CustomScrollViewItem {
  source?: string | number;
  id?: string | number;
  key?: string;
  title?: string;
}

interface CustomScrollViewProps<T extends CustomScrollViewItem> {
  data: T[];
  renderItem: ({ item, index }: { item: T; index: number }) => React.ReactNode;
  numColumns?: number; // 如果不提供，将使用响应式默认值
  loading?: boolean;
  loadingMore?: boolean;
  error?: string | null;
  onEndReached?: () => void;
  loadMoreThreshold?: number;
  emptyMessage?: string;
  ListFooterComponent?: React.ComponentType<Record<string, never>> | React.ReactElement | null;
}

// 虚拟化窗口参数：可视区上下各保留约 3 屏内容，兼顾滑动流畅与内存占用
const FLAT_LIST_WINDOW_SIZE = 7;
// 每批最多渲染 12 项，避免长列表初次挂载/快速滑动时一次性建太多节点
const FLAT_LIST_MAX_TO_RENDER_PER_BATCH = 12;
// 回到顶部按钮显隐节流：200ms 内最多切换一次
const SCROLL_TO_TOP_THROTTLE_MS = 200;
// 回到顶部按钮出现阈值（滚动距离超过该值时显示）
const SCROLL_TO_TOP_THRESHOLD = 200;
// 回到顶部后聚焦首卡的等待时间（等滚动动画基本结束）
const SCROLL_TO_TOP_FOCUS_DELAY_MS = 500;

// 动态样式依赖响应式间距/卡片宽：抽到模块级工厂，组件内用 useMemo 缓存，避免每次渲染都重建
const createListStyles = (spacing: number, cardWidth: number) =>
  StyleSheet.create({
    listContent: {
      paddingBottom: spacing * 2,
      paddingHorizontal: spacing / 2,
    },
    rowContainer: {
      // 与原来满行 space-around 的分布保持一致；行间距由这里承担
      justifyContent: "space-around",
      marginBottom: spacing,
    },
    itemContainer: {
      width: cardWidth,
    },
    itemWithMargin: {
      width: cardWidth,
      marginRight: spacing,
    },
    scrollToTopButton: {
      position: 'absolute',
      right: spacing,
      bottom: spacing * 2,
      backgroundColor: 'rgba(0, 0, 0, 0.6)',
      padding: spacing,
      borderRadius: spacing,
    },
  });

function CustomScrollView<T extends CustomScrollViewItem>({
  data,
  renderItem,
  numColumns,
  loading = false,
  loadingMore = false,
  error = null,
  onEndReached,
  loadMoreThreshold = 200,
  emptyMessage = "暂无内容",
  ListFooterComponent,
}: CustomScrollViewProps<T>) {
  const flatListRef = useRef<FlatList<T>>(null);
  const firstCardRef = useRef<{ focus: () => void } | null>(null); // <--- 新增
  const [showScrollToTop, setShowScrollToTop] = useState(false);
  const responsiveConfig = useResponsiveLayout();
  const commonStyles = getCommonResponsiveStyles(responsiveConfig);
  const { deviceType, cardHeight, spacing } = responsiveConfig;

  // 回到顶部按钮显隐的节流状态：只记最新值，不触发渲染
  const showScrollToTopRef = useRef(false);
  const lastScrollToTopToggleRef = useRef(0);

  // 使用响应式列数，如果没有明确指定的话
  const effectiveColumns = numColumns || responsiveConfig.columns;

  // 动态样式：只在间距/卡片宽变化时重建
  const styles = useMemo(
    () => createListStyles(spacing, responsiveConfig.cardWidth),
    [spacing, responsiveConfig.cardWidth]
  );

  // 卡片行高估算（供 getItemLayout 做滚动估算）：
  // TV 端卡片为固定高（海报 240 + 标题区 60），估算准确；
  // 手机/平板标题可能 1–2 行、还可能带“继续观看”标签，行高只能取中间值估算，
  // 若实际行高与估算有偏差，滚动位置会有轻微漂移（真机需回归验证）
  const titleReserve = deviceType === "tv" ? 60 : deviceType === "tablet" ? 44 : 40;
  const rowHeight = cardHeight + titleReserve + spacing;
  const getItemLayout = useCallback(
    (_data: ArrayLike<T> | null | undefined, index: number) => {
      // numColumns > 1 时 VirtualizedList 按行分组，index 为行号
      return { length: rowHeight, offset: rowHeight * index, index };
    },
    [rowHeight]
  );

  // key：首选 source + id 组合，同名影片分属不同源时也不会撞 key，且跨刷新稳定
  const keyExtractor = useCallback((item: T, index: number) => {
    if (item?.source != null && item?.id != null) {
      return `${item.source}:${item.id}`;
    }
    // 收藏页数据没有 source/id 字段，只有拼好的 key（source+id），直接复用
    if (typeof item?.key === "string" && item.key) {
      return item.key;
    }
    // 兜底：缺失时用 title + 下标（仅保证本次唯一，不保证跨刷新稳定）
    return `${item?.title ?? "item"}-${index}`;
  }, []);

  // 添加返回键处理逻辑
  useEffect(() => {
    if (deviceType === 'tv') {
      const backHandler = BackHandler.addEventListener('hardwareBackPress', () => {
        if (showScrollToTop) {
          scrollToTop();
          return true; // 阻止默认的返回行为
        }
        return false; // 允许默认的返回行为
      });

      return () => backHandler.remove();
    }
  }, [showScrollToTop,deviceType]);

  const handleScroll = useCallback(
    ({ nativeEvent }: { nativeEvent: NativeScrollEvent }) => {
      const { layoutMeasurement, contentOffset, contentSize } = nativeEvent;

      // 显示/隐藏返回顶部按钮：状态没变不 setState，且 200ms 内最多切换一次，避免滚动时反复重渲染
      const shouldShow = contentOffset.y > SCROLL_TO_TOP_THRESHOLD;
      const now = Date.now();
      if (
        shouldShow !== showScrollToTopRef.current &&
        now - lastScrollToTopToggleRef.current >= SCROLL_TO_TOP_THROTTLE_MS
      ) {
        showScrollToTopRef.current = shouldShow;
        lastScrollToTopToggleRef.current = now;
        setShowScrollToTop(shouldShow);
      }

      // 滑到底部附近时加载更多（阈值沿用调用方传入的像素值，行为与原来一致）
      const isCloseToBottom = layoutMeasurement.height + contentOffset.y >= contentSize.height - loadMoreThreshold;
      if (isCloseToBottom && !loadingMore && onEndReached) {
        onEndReached();
      }
    },
    [onEndReached, loadingMore, loadMoreThreshold]
  );

  const scrollToTop = () => {
    flatListRef.current?.scrollToOffset({ offset: 0, animated: true });
    // 滚动动画结束后聚焦第一个卡片
    setTimeout(() => {
      firstCardRef.current?.focus();
    }, SCROLL_TO_TOP_FOCUS_DELAY_MS); // 500ms 适配大多数动画时长
  };

  const renderFooter = () => {
    if (ListFooterComponent) {
      if (React.isValidElement(ListFooterComponent)) {
        return ListFooterComponent;
      } else if (typeof ListFooterComponent === "function") {
        const Component = ListFooterComponent as React.ComponentType<Record<string, never>>;
        return <Component />;
      }
      return null;
    }
    if (loadingMore) {
      return <ActivityIndicator style={{ marginVertical: 20 }} size="large" />;
    }
    return null;
  };

  // 列表项包一层定宽容器，与原来按行分组时的卡片宽度保持一致；
  // 仅末行不满行时的最后一项去掉右边距（与原来 partialRow 的处理一致）
  const renderFlatItem = useCallback(
    ({ item, index }: { item: T; index: number }) => {
      const isLastItemInPartialRow =
        data.length % effectiveColumns !== 0 && index === data.length - 1;
      return (
        <View style={isLastItemInPartialRow ? styles.itemContainer : styles.itemWithMargin}>
          {renderItem({ item, index })}
        </View>
      );
    },
    [renderItem, styles, data.length, effectiveColumns]
  );

  if (loading) {
    return (
      <View style={commonStyles.center}>
        <ActivityIndicator size="large" />
      </View>
    );
  }

  if (error) {
    return (
      <View style={commonStyles.center}>
        <ThemedText type="subtitle" style={{ padding: responsiveConfig.spacing }}>
          {error}
        </ThemedText>
      </View>
    );
  }

  if (data.length === 0) {
    return (
      <View style={commonStyles.center}>
        <ThemedText>{emptyMessage}</ThemedText>
      </View>
    );
  }

  return (
    <View style={{ flex: 1 }}>
      <FlatList
        // 列数变化（横竖屏切换）时重建列表，避免 numColumns 运行时变更错乱
        key={`grid-${effectiveColumns}`}
        ref={flatListRef}
        data={data}
        renderItem={renderFlatItem}
        keyExtractor={keyExtractor}
        numColumns={effectiveColumns}
        getItemLayout={getItemLayout}
        windowSize={FLAT_LIST_WINDOW_SIZE}
        maxToRenderPerBatch={FLAT_LIST_MAX_TO_RENDER_PER_BATCH}
        initialNumToRender={effectiveColumns * 3}
        removeClippedSubviews={false}
        contentContainerStyle={styles.listContent}
        columnWrapperStyle={styles.rowContainer}
        onScroll={handleScroll}
        scrollEventThrottle={16}
        showsVerticalScrollIndicator={responsiveConfig.deviceType !== 'tv'}
        ListEmptyComponent={
          <View style={commonStyles.center}>
            <ThemedText>{emptyMessage}</ThemedText>
          </View>
        }
        ListFooterComponent={renderFooter()}
      />
      {deviceType!=='tv' && (
        <TouchableOpacity
          style={[styles.scrollToTopButton, { opacity: showScrollToTop ? 1 : 0 }]}
          onPress={scrollToTop}
          activeOpacity={0.8}
        >
          <ThemedText>⬆️</ThemedText>
        </TouchableOpacity>
      )}
    </View>
  );
}

export default CustomScrollView;
