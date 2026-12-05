import { create } from "zustand";
import { SettingsManager } from "@/services/storage";
import { api, ServerConfig } from "@/services/api";
import { storageConfig } from "@/services/storageConfig";
import { clearAuthCookies } from "@/services/secureStorage";
import Toast from "react-native-toast-message";
import Logger from "@/utils/Logger";

const logger = Logger.withTag('SettingsStore');

// 模块级引用：当前正在进行的 fetchServerConfig Promise。
// 供 authStore.checkLoginStatus 直接 await，避免用固定超时轮询导致冷启动误判。
let serverConfigPromise: Promise<void> | null = null;

/**
 * 判断主机名是否属于内网/本机（允许 http 的例外）。
 * 例外原因：内网源通常没有受信任的公网证书，强制 https 会导致自签证书或
 * 无证书的内网服务直接连不上；而公网明文 http 会被窃听、篡改，必须升级。
 * 内网范围：10/8、172.16-31/12、192.168/16、127/8 回环、169.254 链路本地、
 * localhost、.local（mDNS 局域网域名）、单标签局域网主机名。
 */
function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    return false;
  }
  if (host === 'localhost' || host === '::1' || host.endsWith('.local')) {
    return true;
  }
  if (/^127\./.test(host) || /^169\.254\./.test(host)) {
    return true;
  }
  if (/^10\./.test(host) || /^192\.168\./.test(host)) {
    return true;
  }
  const secondOctet = host.match(/^172\.(\d+)\./);
  if (secondOctet) {
    const n = parseInt(secondOctet[1], 10);
    if (n >= 16 && n <= 31) {
      return true;
    }
  }
  // 公网 IPv4：不是内网段，一律视为公网。
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return false;
  }
  // 单标签主机名（如 nas、oriontv）一般是局域网设备，允许 http。
  if (!host.includes('.')) {
    return true;
  }
  return false;
}

function getHostname(urlWithoutScheme: string): string {
  const hostPart = urlWithoutScheme.split('/')[0];
  // 去掉端口（IPv6 的 [::1]:8080 形式先去括号再处理，端口不影响内外网判断）。
  if (hostPart.startsWith('[')) {
    return hostPart.slice(0, hostPart.indexOf(']') + 1);
  }
  return hostPart.split(':')[0];
}

/**
 * 规范化 API 地址：
 * - 内网 IP / localhost / .local：允许 http（保留原有“IP 或带端口补 http”的逻辑，
 *   但只对内网生效）；
 * - 公网域名/IP：自动升级为 https，并返回 upgradedToHttps 供调用方提示用户；
 * - 已带 https 的地址保持不变；已带 http 的公网地址升级为 https。
 */
function normalizeApiBaseUrl(rawUrl: string): { url: string; upgradedToHttps: boolean } {
  let url = rawUrl.trim();
  if (url.endsWith('/')) {
    url = url.slice(0, -1);
  }
  const schemeMatch = url.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    const rest = url.slice(schemeMatch[0].length);
    const hostname = getHostname(rest);
    if (scheme === 'http' && !isPrivateOrLocalHost(hostname)) {
      return { url: `https://${rest}`, upgradedToHttps: true };
    }
    return { url, upgradedToHttps: false };
  }
  // 未带协议：内网补 http，公网补 https（原有逻辑中“所有 IP 补 http”改为只对内网 IP 生效）。
  const hostname = getHostname(url);
  if (isPrivateOrLocalHost(hostname)) {
    return { url: `http://${url}`, upgradedToHttps: false };
  }
  return { url: `https://${url}`, upgradedToHttps: true };
}

/**
 * 获取当前正在进行的 fetchServerConfig Promise（若没有则返回 null）。
 * 调用方可 await 它以确保 serverConfig 已就绪，而不是用固定超时轮询。
 */
export function getServerConfigPromise(): Promise<void> | null {
  return serverConfigPromise;
}

interface SettingsState {
  apiBaseUrl: string;
  m3uUrl: string;
  remoteInputEnabled: boolean;
  videoSource: {
    enabledAll: boolean;
    sources: {
      [key: string]: boolean;
    };
  };
  isModalVisible: boolean;
  serverConfig: ServerConfig | null;
  isLoadingServerConfig: boolean;
  loadSettings: () => Promise<void>;
  fetchServerConfig: () => Promise<void>;
  setApiBaseUrl: (url: string) => void;
  setM3uUrl: (url: string) => void;
  setRemoteInputEnabled: (enabled: boolean) => void;
  saveSettings: () => Promise<void>;
  setVideoSource: (config: { enabledAll: boolean; sources: { [key: string]: boolean } }) => void;
  showModal: () => void;
  hideModal: () => void;
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  apiBaseUrl: "",
  m3uUrl: "",
  liveStreamSources: [],
  remoteInputEnabled: false,
  isModalVisible: false,
  serverConfig: null,
  isLoadingServerConfig: false,
  videoSource: {
    enabledAll: true,
    sources: {},
  },
  loadSettings: async () => {
    const settings = await SettingsManager.get();
    set({
      apiBaseUrl: settings.apiBaseUrl,
      m3uUrl: settings.m3uUrl,
      remoteInputEnabled: settings.remoteInputEnabled || false,
      videoSource: settings.videoSource || {
        enabledAll: true,
        sources: {},
      },
    });
    if (settings.apiBaseUrl) {
      api.setBaseUrl(settings.apiBaseUrl);
      await get().fetchServerConfig();
    }
  },
  fetchServerConfig: () => {
    const p = (async () => {
      set({ isLoadingServerConfig: true });
      try {
        const config = await api.getServerConfig();
        if (config) {
          storageConfig.setStorageType(config.StorageType);
          set({ serverConfig: config });
        }
      } catch (error) {
        set({ serverConfig: null });
        logger.error("Failed to fetch server config:", error);
      } finally {
        set({ isLoadingServerConfig: false });
      }
    })();
    serverConfigPromise = p;
    return p;
  },
  setApiBaseUrl: (url) => set({ apiBaseUrl: url }),
  setM3uUrl: (url) => set({ m3uUrl: url }),
  setRemoteInputEnabled: (enabled) => set({ remoteInputEnabled: enabled }),
  setVideoSource: (config) => set({ videoSource: config }),
  saveSettings: async () => {
    const { apiBaseUrl, m3uUrl, remoteInputEnabled, videoSource } = get();
    const currentSettings = await SettingsManager.get()
    const currentApiBaseUrl = currentSettings.apiBaseUrl;
    let processedApiBaseUrl = apiBaseUrl.trim();
    if (processedApiBaseUrl.endsWith("/")) {
      processedApiBaseUrl = processedApiBaseUrl.slice(0, -1);
    }

    // 内网地址允许 http，公网地址自动升级为 https 并提示用户。
    const normalized = normalizeApiBaseUrl(processedApiBaseUrl);
    processedApiBaseUrl = normalized.url;
    if (normalized.upgradedToHttps) {
      logger.warn('公网 API 地址已自动升级为 https:', processedApiBaseUrl);
      Toast.show({
        type: 'info',
        text1: '已自动使用 https',
        text2: '公网地址已升级为 https 加密连接',
      });
    }

    await SettingsManager.save({
      apiBaseUrl: processedApiBaseUrl,
      m3uUrl,
      remoteInputEnabled,
      videoSource,
    });
    if ( currentApiBaseUrl !== processedApiBaseUrl) {
      await clearAuthCookies();
    }
    api.setBaseUrl(processedApiBaseUrl);
    // Also update the URL in the state so the input field shows the processed URL
    set({ isModalVisible: false, apiBaseUrl: processedApiBaseUrl });
    await get().fetchServerConfig();
  },
  showModal: () => set({ isModalVisible: true }),
  hideModal: () => set({ isModalVisible: false }),
}));
