import AsyncStorage from "@react-native-async-storage/async-storage";
import { api, PlayRecord as ApiPlayRecord, Favorite as ApiFavorite } from "./api";
import { storageConfig } from "./storageConfig";
import { secureGet, secureSet, secureDelete } from "./secureStorage";
import Logger from '@/utils/Logger';

const logger = Logger.withTag('Storage');

// --- Storage Keys ---
const STORAGE_KEYS = {
  SETTINGS: "mytv_settings",
  PLAYER_SETTINGS: "mytv_player_settings",
  FAVORITES: "mytv_favorites",
  PLAY_RECORDS: "mytv_play_records",
  SEARCH_HISTORY: "mytv_search_history",
  LOGIN_CREDENTIALS: "mytv_login_credentials",
} as const;

// --- 分 key 前缀 ---
// 播放器设置、收藏、播放记录不再整表读写：每条记录一个独立 key，读写只碰一条。
// key 形如 mytv_play_records:<source>+<id>，记录 key（source+id）与旧整表保持一致，调用方不用改。
const ITEM_KEY_PREFIX = {
  PLAYER_SETTINGS: "mytv_player_settings:",
  FAVORITES: "mytv_favorites:",
  PLAY_RECORDS: "mytv_play_records:",
} as const;

type LegacyTableName = "PLAYER_SETTINGS" | "FAVORITES" | "PLAY_RECORDS";

// --- Type Definitions (aligned with api.ts) ---
// Re-exporting for consistency, though they are now primarily API types
export type PlayRecord = ApiPlayRecord & {
  introEndTime?: number;
  outroStartTime?: number;
};
export type Favorite = ApiFavorite;

export interface PlayerSettings {
  introEndTime?: number;
  outroStartTime?: number;
  playbackRate?: number;
}

export interface AppSettings {
  apiBaseUrl: string;
  remoteInputEnabled: boolean;
  videoSource: {
    enabledAll: boolean;
    sources: {
      [key: string]: boolean;
    };
  };
  m3uUrl: string;
}

export interface LoginCredentials {
  username: string;
  password: string;
}

// --- Helper ---
const generateKey = (source: string, id: string) => `${source}+${id}`;

// 本会话内已确认迁移完成（旧整表 key 不存在，或已成功拆分并删除）的表。
const migrationDone = new Set<LegacyTableName>();
// 本会话内已试过且失败的表：同一会话内不再重复尝试（避免每次读写都多一次解析），下次启动再试。
const migrationFailed = new Set<LegacyTableName>();

/**
 * 一次性旧数据迁移：首次访问某表时，把旧整表 JSON 按条拆成独立 key。
 * - 只有缺失的独立 key 才写入，已存在的绝不覆盖（防止旧表快照盖掉迁移后产生的新数据）；
 * - 全部写入成功后才删旧 key，任一步失败都保留旧数据并记日志；
 * - 返回 true 表示“旧表已不存在，可走分 key 路径”；false 表示仍需走旧整表回退路径。
 */
async function ensureMigrated(table: LegacyTableName): Promise<boolean> {
  if (migrationDone.has(table)) return true;
  if (migrationFailed.has(table)) return false;
  const legacyKey = STORAGE_KEYS[table];
  const prefix = ITEM_KEY_PREFIX[table];
  try {
    const raw = await AsyncStorage.getItem(legacyKey);
    if (!raw) {
      migrationDone.add(table);
      return true;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      // 旧表损坏：保留原数据不删，记日志；本次走旧表回退，下次启动再试。
      logger.error(`迁移旧数据失败：${legacyKey} 解析失败，已保留旧数据:`, error);
      migrationFailed.add(table);
      return false;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      logger.error(`迁移旧数据失败：${legacyKey} 不是合法的对象表，已保留旧数据`);
      migrationFailed.add(table);
      return false;
    }
    const entries = Object.entries(parsed);
    if (entries.length > 0) {
      // 只写尚不存在的独立 key，避免旧快照覆盖新数据。
      const itemKeys = entries.map(([k]) => `${prefix}${k}`);
      const existing = await AsyncStorage.multiGet(itemKeys);
      const missing: [string, string][] = [];
      existing.forEach(([key, value], index) => {
        if (value === null) missing.push([key, JSON.stringify(entries[index][1])]);
      });
      if (missing.length > 0) {
        await AsyncStorage.multiSet(missing);
      }
    }
    await AsyncStorage.removeItem(legacyKey);
    migrationDone.add(table);
    logger.info(`旧数据迁移完成：${legacyKey} 已拆为 ${entries.length} 条独立 key`);
    return true;
  } catch (error) {
    logger.error(`迁移旧数据失败：${legacyKey}，已保留旧数据:`, error);
    migrationFailed.add(table);
    return false;
  }
}

/** 读一条分 key 记录；读不到且迁移未完成时，回退读旧整表。 */
async function getItemOrLegacy<T>(
  table: LegacyTableName,
  recordKey: string
): Promise<T | null> {
  const prefix = ITEM_KEY_PREFIX[table];
  try {
    if (await ensureMigrated(table)) {
      const raw = await AsyncStorage.getItem(`${prefix}${recordKey}`);
      return raw ? (JSON.parse(raw) as T) : null;
    }
    return await getLegacyEntry<T>(table, recordKey);
  } catch (error) {
    logger.info(`读取记录失败(${prefix}${recordKey}):`, error);
    return null;
  }
}

/** 读旧整表里的单条记录（迁移未完成/失败时的回退路径）。 */
async function getLegacyEntry<T>(table: LegacyTableName, recordKey: string): Promise<T | null> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEYS[table]);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return (parsed?.[recordKey] as T) ?? null;
  } catch (error) {
    logger.info(`读取旧整表失败(${STORAGE_KEYS[table]}):`, error);
    return null;
  }
}

/** 读旧整表全部记录（迁移未完成/失败时的回退路径）。 */
async function getAllLegacy<T>(table: LegacyTableName): Promise<Record<string, T>> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEYS[table]);
    return raw ? JSON.parse(raw) : {};
  } catch (error) {
    logger.info(`读取旧整表失败(${STORAGE_KEYS[table]}):`, error);
    return {};
  }
}

/** 枚举某表全部独立 key 的记录（分 key 路径的 getAll）。 */
async function getAllItems<T>(prefix: string): Promise<Record<string, T>> {
  const allKeys = await AsyncStorage.getAllKeys();
  const itemKeys = allKeys.filter((k) => k.startsWith(prefix));
  if (itemKeys.length === 0) return {};
  const pairs = await AsyncStorage.multiGet(itemKeys);
  const result: Record<string, T> = {};
  for (const [fullKey, value] of pairs) {
    if (value == null) continue;
    try {
      result[fullKey.slice(prefix.length)] = JSON.parse(value);
    } catch {
      logger.info(`解析分 key 记录失败，已跳过: ${fullKey}`);
    }
  }
  return result;
}

/** 删除某表全部独立 key 与旧整表 key（clearAll 用，两边都清，防止旧数据复活）。 */
async function removeAllItems(prefix: string, legacyKey: string): Promise<void> {
  const allKeys = await AsyncStorage.getAllKeys();
  const itemKeys = allKeys.filter((k) => k.startsWith(prefix));
  if (itemKeys.length > 0) {
    await AsyncStorage.multiRemove(itemKeys);
  }
  await AsyncStorage.removeItem(legacyKey);
}

// --- PlayerSettingsManager (Uses AsyncStorage, per-item keys) ---
export class PlayerSettingsManager {
  static async getAll(): Promise<Record<string, PlayerSettings>> {
    try {
      if (await ensureMigrated("PLAYER_SETTINGS")) {
        return await getAllItems<PlayerSettings>(ITEM_KEY_PREFIX.PLAYER_SETTINGS);
      }
      return await getAllLegacy<PlayerSettings>("PLAYER_SETTINGS");
    } catch (error) {
      logger.info("Failed to get all player settings:", error);
      return {};
    }
  }

  static async get(source: string, id: string): Promise<PlayerSettings | null> {
    return getItemOrLegacy<PlayerSettings>("PLAYER_SETTINGS", generateKey(source, id));
  }

  static async save(source: string, id: string, settings: PlayerSettings): Promise<void> {
    const recordKey = generateKey(source, id);
    const hasValue =
      settings.introEndTime !== undefined ||
      settings.outroStartTime !== undefined ||
      settings.playbackRate !== undefined;
    if (await ensureMigrated("PLAYER_SETTINGS")) {
      const itemKey = ITEM_KEY_PREFIX.PLAYER_SETTINGS + recordKey;
      if (!hasValue) {
        // 全部为空：删掉这条记录
        await AsyncStorage.removeItem(itemKey);
        return;
      }
      const existingRaw = await AsyncStorage.getItem(itemKey);
      const existing: PlayerSettings = existingRaw ? JSON.parse(existingRaw) : {};
      await AsyncStorage.setItem(itemKey, JSON.stringify({ ...existing, ...settings }));
      return;
    }
    // 回退：旧整表路径
    const allSettings = await getAllLegacy<PlayerSettings>("PLAYER_SETTINGS");
    if (hasValue) {
      allSettings[recordKey] = { ...allSettings[recordKey], ...settings };
    } else {
      delete allSettings[recordKey];
    }
    await AsyncStorage.setItem(STORAGE_KEYS.PLAYER_SETTINGS, JSON.stringify(allSettings));
  }

  static async remove(source: string, id: string): Promise<void> {
    const recordKey = generateKey(source, id);
    if (await ensureMigrated("PLAYER_SETTINGS")) {
      await AsyncStorage.removeItem(ITEM_KEY_PREFIX.PLAYER_SETTINGS + recordKey);
      return;
    }
    // 回退：旧整表路径（只删旧表里的该条，避免删了分 key 又被旧表复活）
    const allSettings = await getAllLegacy<PlayerSettings>("PLAYER_SETTINGS");
    delete allSettings[recordKey];
    await AsyncStorage.setItem(STORAGE_KEYS.PLAYER_SETTINGS, JSON.stringify(allSettings));
  }

  static async clearAll(): Promise<void> {
    await removeAllItems(ITEM_KEY_PREFIX.PLAYER_SETTINGS, STORAGE_KEYS.PLAYER_SETTINGS);
  }
}

// --- FavoriteManager (Dynamic: API or LocalStorage) ---
export class FavoriteManager {
  private static getStorageType() {
    return storageConfig.getStorageType();
  }

  static async getAll(): Promise<Record<string, Favorite>> {
    if (this.getStorageType() === "localstorage") {
      try {
        if (await ensureMigrated("FAVORITES")) {
          return await getAllItems<Favorite>(ITEM_KEY_PREFIX.FAVORITES);
        }
        return await getAllLegacy<Favorite>("FAVORITES");
      } catch (error) {
        logger.info("Failed to get all local favorites:", error);
        return {};
      }
    }
    return (await api.getFavorites()) as Record<string, Favorite>;
  }

  static async save(source: string, id: string, item: Favorite): Promise<void> {
    const key = generateKey(source, id);
    if (this.getStorageType() === "localstorage") {
      if (await ensureMigrated("FAVORITES")) {
        await AsyncStorage.setItem(
          ITEM_KEY_PREFIX.FAVORITES + key,
          JSON.stringify({ ...item, save_time: Date.now() })
        );
        return;
      }
      // 回退：旧整表路径
      const allFavorites = await getAllLegacy<Favorite>("FAVORITES");
      allFavorites[key] = { ...item, save_time: Date.now() };
      await AsyncStorage.setItem(STORAGE_KEYS.FAVORITES, JSON.stringify(allFavorites));
      return;
    }
    await api.addFavorite(key, item);
  }

  static async remove(source: string, id: string): Promise<void> {
    const key = generateKey(source, id);
    if (this.getStorageType() === "localstorage") {
      if (await ensureMigrated("FAVORITES")) {
        await AsyncStorage.removeItem(ITEM_KEY_PREFIX.FAVORITES + key);
        return;
      }
      // 回退：旧整表路径
      const allFavorites = await getAllLegacy<Favorite>("FAVORITES");
      delete allFavorites[key];
      await AsyncStorage.setItem(STORAGE_KEYS.FAVORITES, JSON.stringify(allFavorites));
      return;
    }
    await api.deleteFavorite(key);
  }

  static async isFavorited(source: string, id: string): Promise<boolean> {
    const key = generateKey(source, id);
    if (this.getStorageType() === "localstorage") {
      if (await ensureMigrated("FAVORITES")) {
        const raw = await AsyncStorage.getItem(ITEM_KEY_PREFIX.FAVORITES + key);
        return raw !== null;
      }
      const allFavorites = await getAllLegacy<Favorite>("FAVORITES");
      return !!allFavorites[key];
    }
    const favorite = await api.getFavorites(key);
    return favorite !== null;
  }

  static async toggle(source: string, id: string, item: Favorite): Promise<boolean> {
    const isFav = await this.isFavorited(source, id);
    if (isFav) {
      await this.remove(source, id);
      return false;
    } else {
      await this.save(source, id, item);
      return true;
    }
  }

  static async clearAll(): Promise<void> {
    if (this.getStorageType() === "localstorage") {
      await removeAllItems(ITEM_KEY_PREFIX.FAVORITES, STORAGE_KEYS.FAVORITES);
      return;
    }
    await api.deleteFavorite();
  }
}

// --- PlayRecordManager (Dynamic: API or LocalStorage) ---
export class PlayRecordManager {
  private static getStorageType() {
    return storageConfig.getStorageType();
  }

  static async getAll(): Promise<Record<string, PlayRecord>> {
    const storageType = this.getStorageType();

    let apiRecords: Record<string, PlayRecord> = {};
    if (storageType === "localstorage") {
      try {
        if (await ensureMigrated("PLAY_RECORDS")) {
          apiRecords = await getAllItems<PlayRecord>(ITEM_KEY_PREFIX.PLAY_RECORDS);
        } else {
          apiRecords = await getAllLegacy<PlayRecord>("PLAY_RECORDS");
        }
      } catch (error) {
        logger.info("Failed to get all local play records:", error);
        return {};
      }
    } else {
      apiRecords = await api.getPlayRecords();
    }

    const localSettings = await PlayerSettingsManager.getAll();
    const mergedRecords: Record<string, PlayRecord> = {};
    for (const key in apiRecords) {
      mergedRecords[key] = {
        ...apiRecords[key],
        ...localSettings[key],
      };
    }

    return mergedRecords;
  }

  static async save(source: string, id: string, record: Omit<PlayRecord, "save_time">): Promise<void> {
    const key = generateKey(source, id);
    const { introEndTime, outroStartTime, ...apiRecord } = record;

    // Player settings are always saved locally
    await PlayerSettingsManager.save(source, id, { introEndTime, outroStartTime });

    if (this.getStorageType() === "localstorage") {
      if (await ensureMigrated("PLAY_RECORDS")) {
        const itemKey = ITEM_KEY_PREFIX.PLAY_RECORDS + key;
        const existingRaw = await AsyncStorage.getItem(itemKey);
        const existing: PlayRecord = existingRaw ? JSON.parse(existingRaw) : {};
        const fullRecord = { ...apiRecord, save_time: Date.now() };
        await AsyncStorage.setItem(itemKey, JSON.stringify({ ...existing, ...fullRecord }));
        return;
      }
      // 回退：旧整表路径
      const allRecords = await getAllLegacy<PlayRecord>("PLAY_RECORDS");
      const fullRecord = { ...apiRecord, save_time: Date.now() };
      allRecords[key] = { ...allRecords[key], ...fullRecord };
      await AsyncStorage.setItem(STORAGE_KEYS.PLAY_RECORDS, JSON.stringify(allRecords));
    } else {
      await api.savePlayRecord(key, apiRecord);
    }
  }

  static async get(source: string, id: string): Promise<PlayRecord | null> {
    const key = generateKey(source, id);
    if (this.getStorageType() === "localstorage") {
      // 本地模式：只读这一条（分 key），再合并本地播放器设置
      const record = await getItemOrLegacy<PlayRecord>("PLAY_RECORDS", key);
      if (!record) return null;
      const settings = await PlayerSettingsManager.get(source, id);
      return { ...record, ...(settings ?? {}) };
    }
    // API 模式：服务端是唯一来源，保持原有 getAll 取单条的行为
    const records = await this.getAll();
    return records[key] || null;
  }

  static async remove(source: string, id: string): Promise<void> {
    const key = generateKey(source, id);
    await PlayerSettingsManager.remove(source, id); // Always remove local settings

    if (this.getStorageType() === "localstorage") {
      if (await ensureMigrated("PLAY_RECORDS")) {
        await AsyncStorage.removeItem(ITEM_KEY_PREFIX.PLAY_RECORDS + key);
        return;
      }
      // 回退：旧整表路径
      const allRecords = await getAllLegacy<PlayRecord>("PLAY_RECORDS");
      delete allRecords[key];
      await AsyncStorage.setItem(STORAGE_KEYS.PLAY_RECORDS, JSON.stringify(allRecords));
    } else {
      await api.deletePlayRecord(key);
    }
  }

  static async clearAll(): Promise<void> {
    await PlayerSettingsManager.clearAll(); // Always clear local settings

    if (this.getStorageType() === "localstorage") {
      await removeAllItems(ITEM_KEY_PREFIX.PLAY_RECORDS, STORAGE_KEYS.PLAY_RECORDS);
    } else {
      await api.deletePlayRecord();
    }
  }
}

// --- SearchHistoryManager (Dynamic: API or LocalStorage) ---
// 搜索历史保留整表存储：最多 20 条短字符串，单表体积小（通常 < 2KB）、读写低频；
// 拆分 key 反而要多一次 getAllKeys 枚举，得不偿失。
export class SearchHistoryManager {
  private static getStorageType() {
    return storageConfig.getStorageType();
  }

  static async get(): Promise<string[]> {
    if (this.getStorageType() === "localstorage") {
      try {
        const data = await AsyncStorage.getItem(STORAGE_KEYS.SEARCH_HISTORY);
        return data ? JSON.parse(data) : [];
      } catch (error) {
        logger.info("Failed to get local search history:", error);
        return [];
      }
    }
    return api.getSearchHistory();
  }

  static async add(keyword: string): Promise<void> {
    const trimmed = keyword.trim();
    if (!trimmed) return;

    if (this.getStorageType() === "localstorage") {
      let history = await this.get();
      history = [trimmed, ...history.filter((k) => k !== trimmed)].slice(0, 20); // Keep latest 20
      await AsyncStorage.setItem(STORAGE_KEYS.SEARCH_HISTORY, JSON.stringify(history));
      return;
    }
    await api.addSearchHistory(trimmed);
  }

  static async clear(): Promise<void> {
    if (this.getStorageType() === "localstorage") {
      await AsyncStorage.removeItem(STORAGE_KEYS.SEARCH_HISTORY);
      return;
    }
    await api.deleteSearchHistory();
  }
}

// --- SettingsManager (Uses AsyncStorage) ---
export class SettingsManager {
  static async get(): Promise<AppSettings> {
    const defaultSettings: AppSettings = {
      apiBaseUrl: "",
      remoteInputEnabled: true,
      videoSource: {
        enabledAll: true,
        sources: {},
      },
      m3uUrl: "",
    };
    try {
      const data = await AsyncStorage.getItem(STORAGE_KEYS.SETTINGS);
      return data ? { ...defaultSettings, ...JSON.parse(data) } : defaultSettings;
    } catch (error) {
      logger.info("Failed to get settings:", error);
      return defaultSettings;
    }
  }

  static async save(settings: Partial<AppSettings>): Promise<void> {
    const currentSettings = await this.get();
    const updatedSettings = { ...currentSettings, ...settings };
    await AsyncStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(updatedSettings));
  }

  static async reset(): Promise<void> {
    await AsyncStorage.removeItem(STORAGE_KEYS.SETTINGS);
  }
}

// --- LoginCredentialsManager (Uses expo-secure-store, see services/secureStorage.ts) ---
// 登录凭据不再以明文存 AsyncStorage；首次读写时自动把旧明文搬到 SecureStore 并删除明文。
export class LoginCredentialsManager {
  static async get(): Promise<LoginCredentials | null> {
    try {
      const data = await secureGet(STORAGE_KEYS.LOGIN_CREDENTIALS);
      return data ? JSON.parse(data) : null;
    } catch (error) {
      logger.info("Failed to get login credentials:", error);
      return null;
    }
  }

  static async save(credentials: LoginCredentials): Promise<void> {
    try {
      await secureSet(STORAGE_KEYS.LOGIN_CREDENTIALS, JSON.stringify(credentials));
    } catch (error) {
      logger.error("Failed to save login credentials:", error);
    }
  }

  static async clear(): Promise<void> {
    try {
      await secureDelete(STORAGE_KEYS.LOGIN_CREDENTIALS);
    } catch (error) {
      logger.error("Failed to clear login credentials:", error);
    }
  }
}
