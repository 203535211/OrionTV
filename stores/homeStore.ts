import { create } from "zustand";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { api, SearchResult, PlayRecord } from "@/services/api";
import { PlayRecordManager } from "@/services/storage";
import useAuthStore from "./authStore";
import { useSettingsStore } from "./settingsStore";
import Logger from "@/utils/Logger";

const logger = Logger.withTag('HomeStore');

export type RowItem = (SearchResult | PlayRecord) & {
  id: string;
  source: string;
  title: string;
  poster: string;
  progress?: number;
  play_time?: number;
  lastPlayed?: number;
  episodeIndex?: number;
  sourceName?: string;
  totalEpisodes?: number;
  year?: string;
  rate?: string;
};

export interface Category {
  title: string;
  type?: "movie" | "tv" | "record";
  tag?: string;
  tags?: string[];
}

const initialCategories: Category[] = [
  { title: "最近播放", type: "record" },
  { title: "热门剧集", type: "tv", tag: "热门" },
  { title: "电视剧", type: "tv", tags: ["国产剧", "美剧", "英剧", "韩剧", "日剧", "港剧", "日本动画", "动画"] },
  {
    title: "电影",
    type: "movie",
    tags: [
      "热门",
      "最新",
      "经典",
      "豆瓣高分",
      "冷门佳片",
      "华语",
      "欧美",
      "韩国",
      "日本",
      "动作",
      "喜剧",
      "爱情",
      "科幻",
      "悬疑",
      "恐怖",
    ],
  },
  { title: "综艺", type: "tv", tag: "综艺" },
  { title: "豆瓣 Top250", type: "movie", tag: "top250" },
];

// 添加缓存项接口
interface CacheItem {
  data: RowItem[];
  timestamp: number;
  type: 'movie' | 'tv' | 'record';
  hasMore: boolean;
}

const CACHE_EXPIRE_TIME = 5 * 60 * 1000; // 5分钟过期
const MAX_CACHE_SIZE = 10; // 最大缓存容量
const MAX_ITEMS_PER_CACHE = 40; // 每个缓存最大条目数

const getCacheKey = (category: Category) => {
  return `${category.type || 'unknown'}-${category.title}-${category.tag || ''}`;
};

const isValidCache = (cacheItem: CacheItem) => {
  return Date.now() - cacheItem.timestamp < CACHE_EXPIRE_TIME;
};

interface HomeState {
  categories: Category[];
  selectedCategory: Category;
  contentData: RowItem[];
  loading: boolean;
  loadingMore: boolean;
  pageStart: number;
  hasMore: boolean;
  error: string | null;
  fetchInitialData: () => Promise<void>;
  loadMoreData: (silent?: boolean) => Promise<void>;
  // 后台静默刷新当前分类（stale-while-revalidate）：不显示 loading，成功后无感替换，失败保留旧缓存。
  refreshCurrentCategory: () => void;
  selectCategory: (category: Category) => Promise<void>;
  refreshPlayRecords: () => Promise<void>;
  clearError: () => void;
}

// 内存缓存，应用生命周期内有效；同时落 AsyncStorage 做持久化（见 loadPersistedCache）。
const dataCache = new Map<string, CacheItem>();

// --- 首页缓存持久化（stale-while-revalidate）---
// 持久化结构：{ version, entries }。数据结构变更时把 HOME_CACHE_VERSION +1，旧缓存整表作废。
// 体积上限与内存缓存一致：最多 10 条、每条 40 项。
const HOME_CACHE_STORAGE_KEY = "mytv_home_cache_v1";
const HOME_CACHE_VERSION = 1;
const PERSIST_DEBOUNCE_MS = 500;

interface PersistedHomeCache {
  version: number;
  entries: Record<string, CacheItem>;
}

let persistedCacheLoaded = false;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

/** 启动后首次读缓存前调用一次：把持久化缓存载入内存 Map。版本不符或结构异常时整表作废。 */
async function loadPersistedCache(): Promise<void> {
  if (persistedCacheLoaded) return;
  persistedCacheLoaded = true;
  try {
    const raw = await AsyncStorage.getItem(HOME_CACHE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as PersistedHomeCache;
    if (!parsed || parsed.version !== HOME_CACHE_VERSION || !parsed.entries || typeof parsed.entries !== "object") {
      // 版本不符或结构异常：整表作废
      await AsyncStorage.removeItem(HOME_CACHE_STORAGE_KEY);
      logger.info("首页缓存版本不符，已作废旧缓存");
      return;
    }
    const entries = Object.entries(parsed.entries)
      .filter(([, item]) => item && Array.isArray(item.data))
      .sort(([, a], [, b]) => (b.timestamp || 0) - (a.timestamp || 0))
      .slice(0, MAX_CACHE_SIZE);
    for (const [key, item] of entries) {
      dataCache.set(key, { ...item, data: item.data.slice(0, MAX_ITEMS_PER_CACHE) });
    }
  } catch (error) {
    logger.info("读取首页持久化缓存失败:", error);
  }
}

/** 防抖写回：缓存变更后 500ms 内合并为一次 AsyncStorage 写入，避免滚动加载时频繁写盘。 */
function schedulePersistCache(): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persistCache();
  }, PERSIST_DEBOUNCE_MS);
}

async function persistCache(): Promise<void> {
  try {
    const entries: Record<string, CacheItem> = {};
    for (const [key, item] of dataCache.entries()) {
      entries[key] = item;
    }
    await AsyncStorage.setItem(
      HOME_CACHE_STORAGE_KEY,
      JSON.stringify({ version: HOME_CACHE_VERSION, entries })
    );
  } catch (error) {
    logger.info("写回首页持久化缓存失败:", error);
  }
}

const useHomeStore = create<HomeState>((set, get) => ({
  categories: initialCategories,
  selectedCategory: initialCategories[0],
  contentData: [],
  loading: true,
  loadingMore: false,
  pageStart: 0,
  hasMore: true,
  error: null,

  fetchInitialData: async () => {
    const { apiBaseUrl } = useSettingsStore.getState();
    await useAuthStore.getState().checkLoginStatus(apiBaseUrl);

    const { selectedCategory } = get();
    const cacheKey = getCacheKey(selectedCategory);

    // 最近播放不缓存，始终实时获取
    if (selectedCategory.type === 'record') {
      set({ loading: true, contentData: [], pageStart: 0, hasMore: true, error: null });
      await get().loadMoreData();
      return;
    }

    // 先从持久化缓存恢复到内存（只做一次），再查缓存
    await loadPersistedCache();

    // 检查缓存
    if (dataCache.has(cacheKey) && isValidCache(dataCache.get(cacheKey)!)) {
      const cachedData = dataCache.get(cacheKey)!;
      set({
        loading: false,
        contentData: cachedData.data,
        pageStart: cachedData.data.length,
        hasMore: cachedData.hasMore,
        error: null
      });
      // stale-while-revalidate：先出缓存，后台静默刷新，成功后无感替换
      get().refreshCurrentCategory();
      return;
    }

    set({ loading: true, contentData: [], pageStart: 0, hasMore: true, error: null });
    await get().loadMoreData();
  },

  refreshCurrentCategory: () => {
    const { selectedCategory } = get();
    // 最近播放不缓存，始终实时获取
    if (selectedCategory.type === 'record') return;
    set({ pageStart: 0, hasMore: true });
    void get().loadMoreData(true);
  },

  loadMoreData: async (silent = false) => {
    const { selectedCategory, pageStart, loadingMore, hasMore } = get();
    if (loadingMore || !hasMore) return;

    if (pageStart > 0 && !silent) {
      set({ loadingMore: true });
    }

    try {
      if (selectedCategory.type === "record") {
        const { isLoggedIn } = useAuthStore.getState();
        if (!isLoggedIn) {
          set({ contentData: [], hasMore: false });
          return;
        }
        const records = await PlayRecordManager.getAll();
        const rowItems = Object.entries(records)
          .map(([key, record]) => {
            const [source, id] = key.split("+");
            return {
              ...record,
              id,
              source,
              progress: record.play_time / record.total_time,
              poster: record.cover,
              sourceName: record.source_name,
              episodeIndex: record.index,
              totalEpisodes: record.total_episodes,
              lastPlayed: record.save_time,
              play_time: record.play_time,
            };
          })
          // .filter((record) => record.progress !== undefined && record.progress > 0 && record.progress < 1)
          .sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0));

        set({ contentData: rowItems, hasMore: false });
      } else if (selectedCategory.type && selectedCategory.tag) {
        const result = await api.getDoubanData(
          selectedCategory.type,
          selectedCategory.tag,
          20,
          pageStart
        );

        const newItems = result.list.map((item) => ({
          ...item,
          id: item.title,
          source: "douban",
        })) as RowItem[];

        const cacheKey = getCacheKey(selectedCategory);

        if (pageStart === 0) {
          // 清理过期缓存
          for (const [key, value] of dataCache.entries()) {
            if (!isValidCache(value)) {
              dataCache.delete(key);
            }
          }

          // 如果缓存太大，删除最旧的项
          if (dataCache.size >= MAX_CACHE_SIZE) {
            const oldestKey = Array.from(dataCache.keys())[0];
            dataCache.delete(oldestKey);
          }

          // 限制缓存的数据条目数，但不限制显示的数据
          const cacheItems = newItems.slice(0, MAX_ITEMS_PER_CACHE);

          // 存储新缓存
          dataCache.set(cacheKey, {
            data: cacheItems,
            timestamp: Date.now(),
            type: selectedCategory.type,
            hasMore: true // 始终为 true，因为我们允许继续加载
          });
          schedulePersistCache();

          set({
            contentData: newItems, // 使用完整的新数据
            pageStart: newItems.length,
            hasMore: result.list.length !== 0,
          });
        } else {
          // 增量加载时更新缓存
          const existingCache = dataCache.get(cacheKey);
          if (existingCache) {
            // 只有当缓存数据少于最大限制时才更新缓存
            if (existingCache.data.length < MAX_ITEMS_PER_CACHE) {
              const updatedData = [...existingCache.data, ...newItems];
              const limitedCacheData = updatedData.slice(0, MAX_ITEMS_PER_CACHE);

              dataCache.set(cacheKey, {
                ...existingCache,
                data: limitedCacheData,
                hasMore: true // 始终为 true，因为我们允许继续加载
              });
              schedulePersistCache();
            }
          }

          // 更新状态时使用所有数据
          set((state) => ({
            contentData: [...state.contentData, ...newItems],
            pageStart: state.pageStart + newItems.length,
            hasMore: result.list.length !== 0,
          }));
        }
      } else if (selectedCategory.tags) {
        // It's a container category, do not load content, but clear current content
        set({ contentData: [], hasMore: false });
      } else {
        set({ hasMore: false });
      }
    } catch (err: unknown) {
      // 静默刷新失败：保留旧缓存，不弹错、不清空内容
      if (silent) {
        logger.info("首页后台静默刷新失败，已保留缓存:", err);
        return;
      }
      const message = err instanceof Error ? err.message : "";
      let errorMessage = "加载失败，请重试";

      if (message === "API_URL_NOT_SET") {
        errorMessage = "请点击右上角设置按钮，配置您的服务器地址";
      } else if (message === "UNAUTHORIZED") {
        // 会话超时：API 层已尝试自动重登并重试，仍失败说明重登也没成功，
        // 此时才提示用户重新登录（登录框由 restoreSession 弹出）。
        errorMessage = "认证失败，请重新登录";
      } else if (message.includes("Network")) {
        errorMessage = "网络连接失败，请检查网络连接";
      } else if (message.includes("timeout")) {
        errorMessage = "请求超时，请检查网络或服务器状态";
      } else if (message.includes("404")) {
        errorMessage = "服务器API路径不正确，请检查服务器配置";
      } else if (message.includes("500")) {
        errorMessage = "服务器内部错误，请联系管理员";
      } else if (message.includes("403")) {
        errorMessage = "访问被拒绝，请检查权限设置";
      }

      set({ error: errorMessage });
    } finally {
      set({ loading: false, loadingMore: false });
    }
  },

  selectCategory: async (category: Category) => {
    const currentCategory = get().selectedCategory;
    const cacheKey = getCacheKey(category);

    if (currentCategory.title !== category.title || currentCategory.tag !== category.tag) {
      set({
        selectedCategory: category,
        contentData: [],
        pageStart: 0,
        hasMore: true,
        error: null
      });

      if (category.type === 'record') {
        get().fetchInitialData();
        return;
      }

      // 先从持久化缓存恢复到内存（只做一次），再查缓存
      await loadPersistedCache();

      const cachedData = dataCache.get(cacheKey);
      if (cachedData && isValidCache(cachedData)) {
        set({
          contentData: cachedData.data,
          pageStart: cachedData.data.length,
          hasMore: cachedData.hasMore,
          loading: false
        });
        // stale-while-revalidate：先出缓存，后台静默刷新，成功后无感替换
        get().refreshCurrentCategory();
      } else {
        // 删除过期缓存
        if (cachedData) {
          dataCache.delete(cacheKey);
          schedulePersistCache();
        }
        get().fetchInitialData();
      }
    }
  },

  refreshPlayRecords: async () => {
    const { apiBaseUrl } = useSettingsStore.getState();
    // 设置尚未加载完成（apiBaseUrl 为空）时无法判断登录态，直接跳过，
    // 避免冷启动首帧（子组件 focus 早于 loadSettings 完成）误删"最近播放"分类。
    if (!apiBaseUrl) return;
    await useAuthStore.getState().checkLoginStatus(apiBaseUrl);
    const { isLoggedIn } = useAuthStore.getState();
    if (!isLoggedIn) {
      set((state) => {
        const recordCategoryExists = state.categories.some((c) => c.type === "record");
        if (recordCategoryExists) {
          const newCategories = state.categories.filter((c) => c.type !== "record");
          if (state.selectedCategory.type === "record") {
            get().selectCategory(newCategories[0] || null);
          }
          return { categories: newCategories };
        }
        return {};
      });
      return;
    }
    const records = await PlayRecordManager.getAll();
    const hasRecords = Object.keys(records).length > 0;
    set((state) => {
      const recordCategoryExists = state.categories.some((c) => c.type === "record");
      if (hasRecords && !recordCategoryExists) {
        return { categories: [initialCategories[0], ...state.categories] };
      }
      if (!hasRecords && recordCategoryExists) {
        const newCategories = state.categories.filter((c) => c.type !== "record");
        if (state.selectedCategory.type === "record") {
          get().selectCategory(newCategories[0] || null);
        }
        return { categories: newCategories };
      }
      return {};
    });

    get().fetchInitialData();
  },

  clearError: () => {
    set({ error: null });
  },
}));

export default useHomeStore;
