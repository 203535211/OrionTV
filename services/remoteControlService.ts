import TCPHttpServer from "./tcpHttpServer";
import { getRemoteToken as secureGetRemoteToken, saveRemoteToken as secureSaveRemoteToken } from "./secureStorage";
import Logger from '@/utils/Logger';

const logger = Logger.withTag('RemoteControl');

// 遥控配对 token 存在 expo-secure-store（见 services/secureStorage.ts），
// 失败时回退 AsyncStorage；调用方只用下面两个函数，不用关心后端。

// 限流参数：同一秒内 POST 请求上限，超过返回 429。
// 遥控页正常使用远低于该频率，该值只拦刷接口/猜 token 的行为。
const RATE_LIMIT_PER_SECOND = 5;
// 单条遥控消息长度上限（字符数），超过返回 400。
const MAX_MESSAGE_LENGTH = 500;

/** 生成足够长度的随机 token（Math.random + Date.now 拼接，不引入新依赖）。 */
function generateRandomToken(): string {
  let token = '';
  // 4 段随机串 + 时间戳 + 1 段随机串，长度约 60+ 字符，暴力猜测不可行。
  for (let i = 0; i < 4; i++) {
    token += Math.random().toString(36).slice(2);
  }
  token += Date.now().toString(36);
  token += Math.random().toString(36).slice(2);
  return token;
}

/** 读 token（走 secureStorage，SecureStore 优先）。 */
async function getRemoteToken(): Promise<string | null> {
  try {
    return await secureGetRemoteToken();
  } catch (error) {
    logger.warn('[RemoteControl] 读取遥控 token 失败:', error);
    return null;
  }
}

/** 存 token（走 secureStorage，SecureStore 优先）。 */
async function saveRemoteToken(token: string): Promise<void> {
  await secureSaveRemoteToken(token);
}

const getRemotePageHTML = (token: string) => {
  return `
  <!DOCTYPE html>
  <html>
  <head>
    <title>OrionTV Remote</title>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, user-scalable=no">
    <style>
      body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; margin: 0; background-color: #121212; color: white; }
      h3 { color: #eee; }
      #container { display: flex; flex-direction: column; align-items: center; width: 90%; max-width: 400px; }
      #text { width: 100%; padding: 15px; font-size: 16px; border-radius: 8px; border: 1px solid #333; background-color: #2a2a2a; color: white; margin-bottom: 20px; box-sizing: border-box; }
      button { width: 100%; padding: 15px; font-size: 18px; font-weight: bold; border: none; border-radius: 8px; background-color: #007AFF; color: white; cursor: pointer; }
      button:active { background-color: #0056b3; }
    </style>
  </head>
  <body>
    <div id="container">
      <h3>向电视发送文本</h3>
      <input id="text" placeholder="请输入..." />
      <button onclick="send()">发送</button>
    </div>
    <script>
      // 配对 token 由电视端在返回遥控页时注入，页面请求均携带该 token。
      // 注意：GET / 本身不鉴权（页面不敏感），token 随页面下发是配对模型的一部分，
      // 局域网内能拿到页面即视为已配对；不要把 token 打印到页面可见位置。
      var REMOTE_TOKEN = ${JSON.stringify(token)};
      function authHeaders() {
        return { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + REMOTE_TOKEN };
      }
      window.addEventListener('DOMContentLoaded', () => {
        fetch('/handshake', { method: 'POST', headers: authHeaders() }).catch(err => console.warn('Handshake failed:', err));
      });
      function send() {
        const input = document.getElementById("text");
        const value = input.value;
        if (value) {
          fetch("/message", {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify({ message: value })
          })
          .catch(err => console.warn('Message send failed:', err));
          input.value = '';
        }
      }
    </script>
  </body>
  </html>
  `;
};

class RemoteControlService {
  private httpServer: TCPHttpServer;
  private onMessage: (message: string) => void = () => {};
  private onHandshake: () => void = () => {};
  // 内存缓存的 token：服务启动时从存储加载，避免每次请求都读 AsyncStorage。
  private cachedToken: string | null = null;
  // 基础限流状态：按 1 秒窗口计数。
  private rateLimitWindowStart = 0;
  private rateLimitCount = 0;

  constructor() {
    this.httpServer = new TCPHttpServer();
    this.setupRequestHandler();
  }

  /** 首次启动生成随机 token 并持久化；已有则直接复用。 */
  private async getOrCreateToken(): Promise<string> {
    if (this.cachedToken) {
      return this.cachedToken;
    }
    let token = await getRemoteToken();
    if (!token) {
      token = generateRandomToken();
      await saveRemoteToken(token);
      logger.debug('[RemoteControl] 已生成新的遥控配对 token');
    }
    this.cachedToken = token;
    return token;
  }

  /** 当前生效的 token（服务启动后才有值）。设置页重置入口由第二批接 UI，调 regenerateToken()。 */
  public async getToken(): Promise<string> {
    return this.getOrCreateToken();
  }

  /**
   * 重置配对 token：旧 token 立即失效，已打开的遥控页需重新打开 GET / 获取新 token。
   * 后端能力已提供；设置页“重置 token”入口由协调员第二批接 UI。
   */
  public async regenerateToken(): Promise<string> {
    const token = generateRandomToken();
    await saveRemoteToken(token);
    this.cachedToken = token;
    logger.debug('[RemoteControl] 遥控配对 token 已重置');
    return token;
  }

  /** 从请求中取 token：请求头 Authorization: Bearer <token>，或 body/query 的 token（二选一）。 */
  private extractToken(request: { headers: { [key: string]: string }; body: string; url: string }): string | null {
    const authHeader = request.headers['authorization'] ?? '';
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      return authHeader.slice(7).trim() || null;
    }
    // body 里的 token（JSON 字段）
    try {
      const parsed = JSON.parse(request.body || '{}');
      if (typeof parsed.token === 'string' && parsed.token) {
        return parsed.token;
      }
    } catch {
      // body 不是 JSON 时忽略，继续看 query
    }
    // query 里的 token（?token=xxx），手动解析，避免依赖运行时的 URLSearchParams。
    const queryIndex = request.url.indexOf('?');
    if (queryIndex !== -1) {
      const queryString = request.url.slice(queryIndex + 1);
      for (const pair of queryString.split('&')) {
        const [key, value] = pair.split('=');
        if (key === 'token' && value) {
          try {
            return decodeURIComponent(value);
          } catch {
            return value;
          }
        }
      }
    }
    return null;
  }

  /** 校验 token：无 token 或 token 不符返回 false。token 为空（未初始化）时一律拒绝。 */
  private isAuthorized(request: { headers: { [key: string]: string }; body: string; url: string }): boolean {
    if (!this.cachedToken) {
      return false;
    }
    const provided = this.extractToken(request);
    return !!provided && provided === this.cachedToken;
  }

  /** 基础限流：每秒最多 RATE_LIMIT_PER_SECOND 次 POST 请求，超了返回 true（应回 429）。 */
  private isRateLimited(): boolean {
    const now = Date.now();
    if (now - this.rateLimitWindowStart >= 1000) {
      this.rateLimitWindowStart = now;
      this.rateLimitCount = 0;
    }
    this.rateLimitCount += 1;
    return this.rateLimitCount > RATE_LIMIT_PER_SECOND;
  }

  private setupRequestHandler() {
    this.httpServer.setRequestHandler((request) => {
      logger.debug("[RemoteControl] Received request:", request.method, request.url);

      try {
        // 去掉 query 部分再匹配路由（如 /message?token=xxx 仍走 /message）。
        const pathname = request.url.split('?')[0];

        if (request.method === "GET" && pathname === "/") {
          // 遥控页本身不敏感，仍可直接访问；token 随页面下发用于后续 POST 鉴权。
          return {
            statusCode: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
            body: getRemotePageHTML(this.cachedToken ?? ''),
          };
        } else if (request.method === "POST" && pathname === "/message") {
          if (this.isRateLimited()) {
            return {
              statusCode: 429,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ error: "请求过于频繁，请稍后再试" }),
            };
          }
          if (!this.isAuthorized(request)) {
            return {
              statusCode: 401,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ error: "未授权，请重新打开遥控页配对" }),
            };
          }
          try {
            const parsedBody = JSON.parse(request.body || "{}");
            const message = parsedBody.message;
            if (typeof message === 'string' && message.length > MAX_MESSAGE_LENGTH) {
              return {
                statusCode: 400,
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ error: `消息过长，最多${MAX_MESSAGE_LENGTH}个字符` }),
              };
            }
            if (message) {
              this.onMessage(message);
            }
            return {
              statusCode: 200,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ status: "ok" }),
            };
          } catch (parseError) {
            logger.info("[RemoteControl] Failed to parse message body:", parseError);
            return {
              statusCode: 400,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ error: "Invalid JSON" }),
            };
          }
        } else if (request.method === "POST" && pathname === "/handshake") {
          if (this.isRateLimited()) {
            return {
              statusCode: 429,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ error: "请求过于频繁，请稍后再试" }),
            };
          }
          if (!this.isAuthorized(request)) {
            return {
              statusCode: 401,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ error: "未授权，请重新打开遥控页配对" }),
            };
          }
          this.onHandshake();
          return {
            statusCode: 200,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: "ok" }),
          };
        } else {
          return {
            statusCode: 404,
            headers: { "Content-Type": "text/plain" },
            body: "Not Found",
          };
        }
      } catch (error) {
        logger.info("[RemoteControl] Request handler error:", error);
        return {
          statusCode: 500,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ error: "Internal Server Error" }),
        };
      }
    });
  }

  public init(actions: { onMessage: (message: string) => void; onHandshake: () => void }) {
    this.onMessage = actions.onMessage;
    this.onHandshake = actions.onHandshake;
  }

  public async startServer(): Promise<string> {
    logger.debug("[RemoteControl] Attempting to start server...");

    try {
      // 先确保 token 已加载/生成，GET / 下发的页面与 POST 校验用同一份 token。
      await this.getOrCreateToken();
      const url = await this.httpServer.start();
      logger.debug(`[RemoteControl] Server started successfully at: ${url}`);
      return url;
    } catch (error) {
      logger.info("[RemoteControl] Failed to start server:", error);
      throw new Error(error instanceof Error ? error.message : "Failed to start server");
    }
  }

  public stopServer() {
    logger.debug("[RemoteControl] Stopping server...");
    this.httpServer.stop();
  }

  public isRunning(): boolean {
    return this.httpServer.getIsRunning();
  }
}

export const remoteControlService = new RemoteControlService();
