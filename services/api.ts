import { SECURE_KEYS, clearAuthCookies, secureSet } from "./secureStorage";

// region: --- Interface Definitions ---
export interface DoubanItem {
  title: string;
  poster: string;
  rate?: string;
}

export interface DoubanResponse {
  code: number;
  message: string;
  list: DoubanItem[];
}

export interface VideoDetail {
  id: string;
  title: string;
  poster: string;
  source: string;
  source_name: string;
  desc?: string;
  type?: string;
  year?: string;
  area?: string;
  director?: string;
  actor?: string;
  remarks?: string;
}

export interface SearchResult {
  id: number;
  title: string;
  poster: string;
  episodes: string[];
  source: string;
  source_name: string;
  class?: string;
  year: string;
  desc?: string;
  type_name?: string;
}

export interface Favorite {
  cover: string;
  title: string;
  source_name: string;
  total_episodes: number;
  search_title: string;
  year: string;
  save_time?: number;
}

export interface PlayRecord {
  title: string;
  source_name: string;
  cover: string;
  index: number;
  total_episodes: number;
  play_time: number;
  total_time: number;
  save_time: number;
  year: string;
}

export interface ApiSite {
  key: string;
  api: string;
  name: string;
  detail?: string;
}

export interface ServerConfig {
  SiteName: string;
  StorageType: "localstorage" | "redis" | string;
}

// 单次请求超时：弱网下最多等 10 秒，避免无限转圈（与 updateService 的 10 秒超时保持一致）
const REQUEST_TIMEOUT_MS = 10_000;
// 网络错误自动重试次数：只重试 1 次
const NETWORK_RETRY_COUNT = 1;

/** _fetch 抛出的分类错误：kind 供上层区分提示；message 保留旧文案关键字以兼容现有判断 */
export type ApiErrorKind = "timeout" | "unauthorized" | "server" | "network" | "http";

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status?: number;

  constructor(kind: ApiErrorKind, message: string, status?: number) {
    super(message);
    this.name = "ApiError";
    this.kind = kind;
    this.status = status;
  }
}

// 是否属于网络层错误（超时 / 断网）：这类错误重试才有意义；
// 业务错误（已拿到 HTTP 响应，如 4xx/5xx）与调用方主动取消（AbortError）不重试
const isRetryableNetworkError = (error: unknown): boolean =>
  error instanceof ApiError && (error.kind === "timeout" || error.kind === "network");

// 已拿到 HTTP 响应时的业务错误分类：5xx 单独归类并提示源站不可用，
// 其余保留旧文案 `HTTP error! status: ${status}`，以便上层按状态码判断
const toHttpError = (status: number): ApiError => {
  if (status >= 500) {
    return new ApiError("server", `HTTP error! status: ${status}，源站暂时不可用，请稍后重试`, status);
  }
  return new ApiError("http", `HTTP error! status: ${status}`, status);
};

export class API {
  public baseURL: string = "";

  // 会话恢复回调（由 authStore 注册），401 时自动重登并重试一次
  private sessionRestorer: (() => Promise<boolean>) | null = null;

  constructor(baseURL?: string) {
    if (baseURL) {
      this.baseURL = baseURL;
    }
  }

  public setBaseUrl(url: string) {
    this.baseURL = url;
  }

  public setSessionRestorer(restorer: (() => Promise<boolean>) | null) {
    this.sessionRestorer = restorer;
  }

  private async _fetch(url: string, options: RequestInit = {}): Promise<Response> {
    if (!this.baseURL) {
      throw new Error("API_URL_NOT_SET");
    }

    // 框架默认会携带 cookie，无需手动设置
    // 网络错误（fetch 抛错/超时）自动重试 1 次；业务错误（已拿到响应，如 4xx/5xx）不重试
    let attempt = 0;
    while (true) {
      try {
        return await this._fetchAttempt(url, options);
      } catch (error) {
        if (attempt < NETWORK_RETRY_COUNT && isRetryableNetworkError(error)) {
          attempt++;
          continue;
        }
        throw error;
      }
    }
  }

  // 单次请求（含 401 自动重登后的重试请求）：超时 + 401 处理 + 业务错误分类
  private async _fetchAttempt(url: string, options: RequestInit): Promise<Response> {
    const response = await this._fetchWithTimeout(url, options);

    if (response.status === 401) {
      // 会话过期：自动重登后重试一次（登录接口本身除外，避免循环）
      if (this.sessionRestorer && !url.startsWith("/api/login")) {
        const restored = await this.sessionRestorer();
        if (restored) {
          const retryResponse = await this._fetchWithTimeout(url, options);
          if (retryResponse.status === 401) {
            throw new ApiError("unauthorized", "UNAUTHORIZED", 401);
          }
          if (!retryResponse.ok) {
            throw toHttpError(retryResponse.status);
          }
          return retryResponse;
        }
      }
      throw new ApiError("unauthorized", "UNAUTHORIZED", 401);
    }

    if (!response.ok) {
      throw toHttpError(response.status);
    }

    return response;
  }

  // 带超时的单次 fetch：调用方传入的 signal（页面取消）与内部超时共用一个 controller；
  // 超时或断网时抛分类错误，调用方主动取消时保持原样 AbortError，不重试
  private async _fetchWithTimeout(url: string, options: RequestInit): Promise<Response> {
    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, REQUEST_TIMEOUT_MS);

    const externalSignal = options.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    try {
      return await fetch(`${this.baseURL}${url}`, { ...options, signal: controller.signal });
    } catch (error) {
      if (timedOut) {
        throw new ApiError("timeout", "请求超时（timeout），请检查网络后重试");
      }
      if (error instanceof Error && error.name === "AbortError") {
        throw error;
      }
      throw new ApiError("network", "Network request failed，请检查网络后重试");
    } finally {
      clearTimeout(timeoutId);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  async login(username?: string | undefined, password?: string): Promise<{ ok: boolean }> {
    const response = await this._fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });

    // 存储 cookie 到安全存储（expo-secure-store，失败回退 AsyncStorage）
    const cookies = response.headers.get("Set-Cookie");
    if (cookies) {
      await secureSet(SECURE_KEYS.AUTH_COOKIES, cookies);
    }

    return response.json();
  }

  async logout(): Promise<{ ok: boolean }> {
    const response = await this._fetch("/api/logout", {
      method: "POST",
    });
    await clearAuthCookies();
    return response.json();
  }

  async getServerConfig(): Promise<ServerConfig> {
    const response = await this._fetch("/api/server-config");
    return response.json();
  }

  async getFavorites(key?: string): Promise<Record<string, Favorite> | Favorite | null> {
    const url = key ? `/api/favorites?key=${encodeURIComponent(key)}` : "/api/favorites";
    const response = await this._fetch(url);
    return response.json();
  }

  async addFavorite(key: string, favorite: Omit<Favorite, "save_time">): Promise<{ success: boolean }> {
    const response = await this._fetch("/api/favorites", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, favorite }),
    });
    return response.json();
  }

  async deleteFavorite(key?: string): Promise<{ success: boolean }> {
    const url = key ? `/api/favorites?key=${encodeURIComponent(key)}` : "/api/favorites";
    const response = await this._fetch(url, { method: "DELETE" });
    return response.json();
  }

  async getPlayRecords(): Promise<Record<string, PlayRecord>> {
    const response = await this._fetch("/api/playrecords");
    return response.json();
  }

  async savePlayRecord(key: string, record: Omit<PlayRecord, "save_time">): Promise<{ success: boolean }> {
    const response = await this._fetch("/api/playrecords", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, record }),
    });
    return response.json();
  }

  async deletePlayRecord(key?: string): Promise<{ success: boolean }> {
    const url = key ? `/api/playrecords?key=${encodeURIComponent(key)}` : "/api/playrecords";
    const response = await this._fetch(url, { method: "DELETE" });
    return response.json();
  }

  async getSearchHistory(): Promise<string[]> {
    const response = await this._fetch("/api/searchhistory");
    return response.json();
  }

  async addSearchHistory(keyword: string): Promise<string[]> {
    const response = await this._fetch("/api/searchhistory", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keyword }),
    });
    return response.json();
  }

  async deleteSearchHistory(keyword?: string): Promise<{ success: boolean }> {
    const url = keyword ? `/api/searchhistory?keyword=${keyword}` : "/api/searchhistory";
    const response = await this._fetch(url, { method: "DELETE" });
    return response.json();
  }

  getImageProxyUrl(imageUrl: string): string {
    return `${this.baseURL}/api/image-proxy?url=${encodeURIComponent(imageUrl)}`;
  }

  async getDoubanData(
    type: "movie" | "tv",
    tag: string,
    pageSize: number = 16,
    pageStart: number = 0
  ): Promise<DoubanResponse> {
    const url = `/api/douban?type=${type}&tag=${encodeURIComponent(tag)}&pageSize=${pageSize}&pageStart=${pageStart}`;
    const response = await this._fetch(url);
    return response.json();
  }

  async searchVideos(query: string): Promise<{ results: SearchResult[] }> {
    const url = `/api/search?q=${encodeURIComponent(query)}`;
    const response = await this._fetch(url);
    return response.json();
  }

  async searchVideo(query: string, resourceId: string, signal?: AbortSignal): Promise<{ results: SearchResult[] }> {
    const url = `/api/search/one?q=${encodeURIComponent(query)}&resourceId=${encodeURIComponent(resourceId)}`;
    const response = await this._fetch(url, { signal });
    const { results } = await response.json();
    return { results: results.filter((item: SearchResult) => item.title === query )};
  }

  async getResources(signal?: AbortSignal): Promise<ApiSite[]> {
    const url = `/api/search/resources`;
    const response = await this._fetch(url, { signal });
    return response.json();
  }

  async getVideoDetail(source: string, id: string): Promise<VideoDetail> {
    const url = `/api/detail?source=${source}&id=${id}`;
    const response = await this._fetch(url);
    return response.json();
  }
}

// 默认实例
export let api = new API();
