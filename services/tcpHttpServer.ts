import TcpSocket from 'react-native-tcp-socket';
import NetInfo from '@react-native-community/netinfo';
import Logger from '@/utils/Logger';

const logger = Logger.withTag('TCPHttpServer');

const PORT = 12346;

interface HttpRequest {
  method: string;
  url: string;
  headers: { [key: string]: string };
  body: string;
}

interface HttpResponse {
  statusCode: number;
  headers: { [key: string]: string };
  body: string;
}

type RequestHandler = (request: HttpRequest) => HttpResponse | Promise<HttpResponse>;

class TCPHttpServer {
  private server: TcpSocket.Server | null = null;
  private isRunning = false;
  private requestHandler: RequestHandler | null = null;

  constructor() {
    this.server = null;
  }

  /**
   * 判断缓存的数据是否已构成一个完整的 HTTP 请求。
   * 只有同时满足以下两点才算完整：
   * 1. 已收到请求头结束标记（\r\n\r\n）；
   * 2. body 长度已达到 Content-Length 声明的长度（无 Content-Length 时视为无 body）。
   * 长度不够说明 TCP 数据还在分片到达，调用方应继续缓存等待，不得丢弃或提前解析。
   */
  private isCompleteHttpRequest(data: string): boolean {
    const headerEndIndex = data.indexOf('\r\n\r\n');
    if (headerEndIndex === -1) {
      return false;
    }
    const headerSection = data.substring(0, headerEndIndex);
    const contentLengthMatch = headerSection.match(/content-length:\s*(\d+)/i);
    if (!contentLengthMatch) {
      return true;
    }
    const contentLength = parseInt(contentLengthMatch[1], 10);
    if (Number.isNaN(contentLength) || contentLength < 0) {
      return true;
    }
    const bodyStartIndex = headerEndIndex + 4;
    // Content-Length 是字节数，不是字符数：中文等多字节字符按字符数算会偏小，
    // 导致已收完的请求被误判为未完成而挂起，所以这里按 UTF-8 字节长度比较。
    const bodyByteLength = new TextEncoder().encode(data.substring(bodyStartIndex)).length;
    return bodyByteLength >= contentLength;
  }

  private parseHttpRequest(data: string): HttpRequest | null {
    try {
      const headerEndIndex = data.indexOf('\r\n\r\n');
      if (headerEndIndex === -1) {
        return null;
      }
      const headerSection = data.substring(0, headerEndIndex);
      const lines = headerSection.split('\r\n');
      const requestLine = lines[0].split(' ');

      if (requestLine.length < 3) {
        return null;
      }

      const method = requestLine[0];
      const url = requestLine[1];
      const headers: { [key: string]: string } = {};

      for (let i = 1; i < lines.length; i++) {
        const line = lines[i];
        const colonIndex = line.indexOf(':');
        if (colonIndex > 0) {
          const key = line.substring(0, colonIndex).trim().toLowerCase();
          const value = line.substring(colonIndex + 1).trim();
          headers[key] = value;
        }
      }

      // 按 Content-Length 截取 body：只取声明的长度，多余字节不混入 body；
      // 长度不足时本函数不应被调用（调用方先用 isCompleteHttpRequest 把关）。
      // 注意：Content-Length 是字节数，这里按字符截取对纯 ASCII 精确；含多字节
      // 字符时截取值可能略大于声明长度，不会截断合法 body（原实现同样按字符串处理）。
      const bodyStartIndex = headerEndIndex + 4;
      const contentLength = parseInt(headers['content-length'] ?? '', 10);
      const rawBody = data.substring(bodyStartIndex);
      const body = !Number.isNaN(contentLength) && contentLength >= 0
        ? rawBody.substring(0, contentLength)
        : rawBody;

      return { method, url, headers, body };
    } catch (error) {
      logger.info('[TCPHttpServer] Error parsing HTTP request:', error);
      return null;
    }
  }

  private formatHttpResponse(response: HttpResponse): string {
    const statusTexts: { [key: number]: string } = {
      200: 'OK',
      400: 'Bad Request',
      401: 'Unauthorized',
      404: 'Not Found',
      429: 'Too Many Requests',
      500: 'Internal Server Error'
    };

    const statusText = statusTexts[response.statusCode] || 'Unknown';
    const headers = {
      'Content-Length': new TextEncoder().encode(response.body).length.toString(),
      'Connection': 'close',
      ...response.headers
    };

    let httpResponse = `HTTP/1.1 ${response.statusCode} ${statusText}\r\n`;
    
    for (const [key, value] of Object.entries(headers)) {
      httpResponse += `${key}: ${value}\r\n`;
    }
    
    httpResponse += '\r\n';
    httpResponse += response.body;

    return httpResponse;
  }

  public setRequestHandler(handler: RequestHandler) {
    this.requestHandler = handler;
  }

  public async start(): Promise<string> {
    const netState = await NetInfo.fetch();
    let ipAddress: string | null = null;
    
    if (netState.type === 'wifi' || netState.type === 'ethernet') {
      ipAddress = (netState.details as { ipAddress?: string } | null)?.ipAddress ?? null;
    }

    if (!ipAddress) {
      // 没有 Wi-Fi / 有线网 IP 就起不来：流量下拿不到局域网地址，
      // 手机也连不进来，直接告诉用户去开 Wi-Fi，不要报笼统的启动失败。
      if (netState.type === 'cellular') {
        throw new Error('当前正在使用流量，远程输入需要 Wi-Fi 才能用。请先开启无线网络，连接到和手机同一个 Wi-Fi，再重新开启远程输入。');
      }
      throw new Error('未连接到 Wi-Fi，远程输入需要 Wi-Fi 才能用。请先开启无线网络，连接到和手机同一个 Wi-Fi，再重新开启远程输入。');
    }

    if (this.isRunning) {
      logger.debug('[TCPHttpServer] Server is already running.');
      return `http://${ipAddress}:${PORT}`;
    }

    return new Promise((resolve, reject) => {
      try {
        this.server = TcpSocket.createServer((socket: TcpSocket.Socket) => {
          logger.debug('[TCPHttpServer] Client connected');
          
          let requestData = '';
          
          socket.on('data', async (data: string | Buffer) => {
            // TCP 数据可能分多次到达：先追加到缓存，只有按 Content-Length
            // 确认请求已完整才解析处理；长度不够就继续等，不要丢弃缓存。
            requestData += data.toString();

            if (!this.isCompleteHttpRequest(requestData)) {
              return;
            }

            try {
              const request = this.parseHttpRequest(requestData);
              if (request && this.requestHandler) {
                const response = await this.requestHandler(request);
                const httpResponse = this.formatHttpResponse(response);
                socket.write(httpResponse);
              } else {
                // Send 400 Bad Request for malformed requests
                const errorResponse = this.formatHttpResponse({
                  statusCode: 400,
                  headers: { 'Content-Type': 'text/plain' },
                  body: 'Bad Request'
                });
                socket.write(errorResponse);
              }
            } catch (error) {
              logger.info('[TCPHttpServer] Error handling request:', error);
              const errorResponse = this.formatHttpResponse({
                statusCode: 500,
                headers: { 'Content-Type': 'text/plain' },
                body: 'Internal Server Error'
              });
              socket.write(errorResponse);
            }

            socket.end();
            requestData = '';
          });

          socket.on('error', (error: Error) => {
            logger.info('[TCPHttpServer] Socket error:', error);
          });

          socket.on('close', () => {
            logger.debug('[TCPHttpServer] Client disconnected');
          });
        });

        this.server.listen({ port: PORT, host: '0.0.0.0' }, () => {
          logger.debug(`[TCPHttpServer] Server listening on ${ipAddress}:${PORT}`);
          this.isRunning = true;
          resolve(`http://${ipAddress}:${PORT}`);
        });

        this.server.on('error', (error: Error) => {
          logger.info('[TCPHttpServer] Server error:', error);
          this.isRunning = false;
          reject(error);
        });

      } catch (error) {
        logger.info('[TCPHttpServer] Failed to start server:', error);
        reject(error);
      }
    });
  }

  public stop() {
    if (this.server && this.isRunning) {
      this.server.close();
      this.server = null;
      this.isRunning = false;
      logger.debug('[TCPHttpServer] Server stopped');
    }
  }

  public getIsRunning(): boolean {
    return this.isRunning;
  }
}

export default TCPHttpServer;