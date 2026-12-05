/**
 * 统一日志管理器
 * 开发环境输出全部级别日志；生产环境仅保留 warn / error，
 * debug / info 在生产环境静默，避免性能日志与调试日志刷屏。
 */

export enum LogLevel {
  DEBUG = 0,
  INFO = 1,
  WARN = 2,
  ERROR = 3,
}

interface LoggerOptions {
  tag?: string;
  level?: LogLevel;
}

// 判断入参是否为 LoggerOptions（带 tag 的对象），用于区分两种重载调用
const isLoggerOptions = (value: unknown): value is LoggerOptions =>
  typeof value === "object" && value !== null && "tag" in value;

class LoggerClass {
  private minLevel: LogLevel = LogLevel.DEBUG;

  /**
   * 设置最小日志级别
   */
  setMinLevel(level: LogLevel): void {
    if (__DEV__) {
      this.minLevel = level;
    }
  }

  /**
   * 格式化日志输出
   */
  private formatMessage(level: string, tag: string | undefined, message: unknown, ...args: unknown[]): void {
    const timestamp = new Date().toISOString().substr(11, 12);
    const prefix = tag ? `[${timestamp}][${level}][${tag}]` : `[${timestamp}][${level}]`;

    switch (level) {
      case 'DEBUG':
        console.log(prefix, message, ...args);
        break;
      case 'INFO':
        console.info(prefix, message, ...args);
        break;
      case 'WARN':
        console.warn(prefix, message, ...args);
        break;
      case 'ERROR':
        console.error(prefix, message, ...args);
        break;
    }
  }

  /**
   * 调试级别日志（仅开发环境输出）
   */
  debug(message: unknown, ...args: unknown[]): void;
  debug(options: LoggerOptions, message: unknown, ...args: unknown[]): void;
  debug(optionsOrMessage: LoggerOptions | unknown, message?: unknown, ...args: unknown[]): void {
    if (!__DEV__) return;

    if (this.minLevel > LogLevel.DEBUG) return;

    if (isLoggerOptions(optionsOrMessage)) {
      this.formatMessage('DEBUG', optionsOrMessage.tag, message, ...args);
    } else {
      this.formatMessage('DEBUG', undefined, optionsOrMessage, message, ...args);
    }
  }

  /**
   * 信息级别日志（仅开发环境输出）
   */
  info(message: unknown, ...args: unknown[]): void;
  info(options: LoggerOptions, message: unknown, ...args: unknown[]): void;
  info(optionsOrMessage: LoggerOptions | unknown, message?: unknown, ...args: unknown[]): void {
    if (!__DEV__) return;

    if (this.minLevel > LogLevel.INFO) return;

    if (isLoggerOptions(optionsOrMessage)) {
      this.formatMessage('INFO', optionsOrMessage.tag, message, ...args);
    } else {
      this.formatMessage('INFO', undefined, optionsOrMessage, message, ...args);
    }
  }

  /**
   * 警告级别日志（开发与生产环境均输出）
   */
  warn(message: unknown, ...args: unknown[]): void;
  warn(options: LoggerOptions, message: unknown, ...args: unknown[]): void;
  warn(optionsOrMessage: LoggerOptions | unknown, message?: unknown, ...args: unknown[]): void {
    if (this.minLevel > LogLevel.WARN) return;

    if (isLoggerOptions(optionsOrMessage)) {
      this.formatMessage('WARN', optionsOrMessage.tag, message, ...args);
    } else {
      this.formatMessage('WARN', undefined, optionsOrMessage, message, ...args);
    }
  }

  /**
   * 错误级别日志（开发与生产环境均输出）
   */
  error(message: unknown, ...args: unknown[]): void;
  error(options: LoggerOptions, message: unknown, ...args: unknown[]): void;
  error(optionsOrMessage: LoggerOptions | unknown, message?: unknown, ...args: unknown[]): void {
    if (this.minLevel > LogLevel.ERROR) return;

    if (isLoggerOptions(optionsOrMessage)) {
      this.formatMessage('ERROR', optionsOrMessage.tag, message, ...args);
    } else {
      this.formatMessage('ERROR', undefined, optionsOrMessage, message, ...args);
    }
  }

  /**
   * 创建带标签的日志实例
   */
  withTag(tag: string): LoggerClass {
    const taggedLogger = new LoggerClass();
    taggedLogger.minLevel = this.minLevel;

    const originalDebug = taggedLogger.debug.bind(taggedLogger);
    const originalInfo = taggedLogger.info.bind(taggedLogger);
    const originalWarn = taggedLogger.warn.bind(taggedLogger);
    const originalError = taggedLogger.error.bind(taggedLogger);

    taggedLogger.debug = (message: unknown, ...args: unknown[]) => originalDebug({ tag }, message, ...args);
    taggedLogger.info = (message: unknown, ...args: unknown[]) => originalInfo({ tag }, message, ...args);
    taggedLogger.warn = (message: unknown, ...args: unknown[]) => originalWarn({ tag }, message, ...args);
    taggedLogger.error = (message: unknown, ...args: unknown[]) => originalError({ tag }, message, ...args);

    return taggedLogger;
  }
}

export const Logger = new LoggerClass();
export default Logger;
