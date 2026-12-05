// secureStorage.ts
// 敏感凭据的安全存储薄封装：优先用 expo-secure-store（系统密钥库），失败时回退 AsyncStorage 并记日志。
//
// 设计说明：
// - expo-secure-store 在个别设备上可能不可用（密钥库异常、值超长等），回退保证功能不断；
//   正常情况下凭据只落在系统密钥库，不再以明文留在 AsyncStorage。
// - 首次启动的旧明文迁移见 migrateLegacyCredentials()：先写 SecureStore、成功后再删明文，
//   任一步失败都保留旧数据并记日志，下次启动再试，绝不丢数据。
// - authCookies 的写侧已迁到 secureStorage（api.ts 登录/登出、settingsStore 换地址时
//   均调 secureSet/clearAuthCookies）；读侧 getAuthCookies() 仍保留 AsyncStorage 回退，
//   以兼容升级前已存在的旧会话，读到旧值会同步回 SecureStore。

import * as SecureStore from "expo-secure-store";
import AsyncStorage from "@react-native-async-storage/async-storage";
import Logger from "@/utils/Logger";

const logger = Logger.withTag("SecureStorage");

// 与 AsyncStorage 旧 key 同名，迁移时按 key 一一对应搬运。
export const SECURE_KEYS = {
  /** 登录用户名/密码（JSON 字符串）。 */
  LOGIN_CREDENTIALS: "mytv_login_credentials",
  /** 登录会话 cookie（api.ts 登录/登出时写入 AsyncStorage）。 */
  AUTH_COOKIES: "authCookies",
  /** 遥控配对 token（remoteControlService 迁移时用）。 */
  REMOTE_TOKEN: "remote_control_token",
} as const;

// 旧明文迁移完成标记（存在 AsyncStorage 里）。失败不写标记，下次启动再试。
const MIGRATION_MARKER_KEY = "mytv_secure_migration_v1";
let migrationAttempted = false;

/**
 * 一次性旧明文迁移：把 AsyncStorage 里的登录凭据与 authCookies 搬到 SecureStore，
 * 成功后删除明文。失败保留旧数据并记日志（下次启动再试）。
 */
export async function migrateLegacyCredentials(): Promise<void> {
  if (migrationAttempted) return;
  migrationAttempted = true;
  try {
    const done = await AsyncStorage.getItem(MIGRATION_MARKER_KEY);
    if (done === "done") return;
    for (const key of [SECURE_KEYS.LOGIN_CREDENTIALS, SECURE_KEYS.AUTH_COOKIES]) {
      const legacy = await AsyncStorage.getItem(key);
      if (!legacy) continue;
      // 先写 SecureStore，成功后再删明文；任一步抛错都会进 catch，旧数据原样保留。
      await SecureStore.setItemAsync(key, legacy);
      await AsyncStorage.removeItem(key);
      logger.info(`已把 ${key} 迁移到安全存储`);
    }
    await AsyncStorage.setItem(MIGRATION_MARKER_KEY, "done");
  } catch (error) {
    // 迁移失败：保留旧明文数据，下次启动再试，绝不删数据。
    logger.error("迁移旧凭据到安全存储失败，已保留旧数据:", error);
  }
}

/** 读：SecureStore 优先；为空或不可用时回退读 AsyncStorage 旧副本（并顺手懒迁移上去）。 */
export async function secureGet(key: string): Promise<string | null> {
  await migrateLegacyCredentials();
  try {
    const value = await SecureStore.getItemAsync(key);
    if (value !== null) return value;
  } catch (error) {
    logger.warn(`读取安全存储失败(${key})，回退到 AsyncStorage:`, error);
  }
  try {
    const legacy = await AsyncStorage.getItem(key);
    if (legacy !== null) {
      // 懒迁移：读到旧值就顺手搬到 SecureStore（失败也不影响本次读取）；
      // 这里不删 AsyncStorage 副本——删除只由 migrateLegacyCredentials() 在确认后做。
      SecureStore.setItemAsync(key, legacy).catch((e) =>
        logger.warn(`懒迁移 ${key} 到安全存储失败:`, e)
      );
    }
    return legacy;
  } catch (error) {
    logger.warn(`读取 AsyncStorage 回退值失败(${key}):`, error);
    return null;
  }
}

/** 写：SecureStore 优先；失败回退 AsyncStorage 并记日志。成功后清理残留的明文副本。 */
export async function secureSet(key: string, value: string): Promise<void> {
  await migrateLegacyCredentials();
  try {
    await SecureStore.setItemAsync(key, value);
    await AsyncStorage.removeItem(key).catch(() => {});
    return;
  } catch (error) {
    logger.warn(`写入安全存储失败(${key})，回退到 AsyncStorage:`, error);
    await AsyncStorage.setItem(key, value);
  }
}

/** 删：两边都删，单边失败只记日志，不抛错。 */
export async function secureDelete(key: string): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(key);
  } catch (error) {
    logger.warn(`删除安全存储失败(${key}):`, error);
  }
  try {
    await AsyncStorage.removeItem(key);
  } catch (error) {
    logger.warn(`删除 AsyncStorage 副本失败(${key}):`, error);
  }
}

/**
 * 读 authCookies：SecureStore 优先；AsyncStorage 完全没有该 key 时才读 SecureStore
 *（兼容升级前已存在的旧会话）。
 */
export async function getAuthCookies(): Promise<string | null> {
  await migrateLegacyCredentials();
  try {
    const legacy = await AsyncStorage.getItem(SECURE_KEYS.AUTH_COOKIES);
    if (legacy !== null) {
      if (legacy === "") {
        // logout 已清 cookie：SecureStore 里的旧副本也要清掉，否则会读到过期会话。
        await SecureStore.deleteItemAsync(SECURE_KEYS.AUTH_COOKIES).catch(() => {});
        return "";
      }
      await SecureStore.setItemAsync(SECURE_KEYS.AUTH_COOKIES, legacy).catch((e) =>
        logger.warn("同步 authCookies 到安全存储失败:", e)
      );
      return legacy;
    }
    return await SecureStore.getItemAsync(SECURE_KEYS.AUTH_COOKIES);
  } catch (error) {
    logger.warn("读取 authCookies 失败:", error);
    return null;
  }
}

/** 清 authCookies：两边都删。 */
export async function clearAuthCookies(): Promise<void> {
  await secureDelete(SECURE_KEYS.AUTH_COOKIES);
}

// ---- 遥控配对 token 的安全存储接口（预留）----
// remoteControlService 迁移时只需把其中的 getRemoteToken / saveRemoteToken 两个函数
// 改成调这里（getRemoteToken / saveRemoteToken），调用方与 key 都不用改。
export const getRemoteToken = (key: string = SECURE_KEYS.REMOTE_TOKEN): Promise<string | null> =>
  secureGet(key);
export const saveRemoteToken = (token: string): Promise<void> =>
  secureSet(SECURE_KEYS.REMOTE_TOKEN, token);
export const clearRemoteToken = (): Promise<void> =>
  secureDelete(SECURE_KEYS.REMOTE_TOKEN);
