// UpdateService.ts
import * as FileSystem from 'expo-file-system';
import * as IntentLauncher from 'expo-intent-launcher';
// import * as Device from 'expo-device';
import Toast from 'react-native-toast-message';
import { version as currentVersion } from '../package.json';
import { UPDATE_CONFIG } from '../constants/UpdateConfig';
import Logger from '@/utils/Logger';
import { Platform } from 'react-native';

const logger = Logger.withTag('UpdateService');

interface VersionInfo {
  version: string;
  downloadUrl: string;
  /** 服务端下发的安装包 SHA-256（小写 hex）；更新接口未下发时为 undefined。 */
  expectedSha256?: string;
  /** 服务端声明的安装包大小（字节）；未下发时为 undefined。 */
  expectedSize?: number;
}

/** 安装包校验结果：verified=hash 一致；unverified-no-hash=无 hash，仅校验了大小；failed=校验失败。 */
export type ApkVerifyStatus = 'verified' | 'unverified-no-hash' | 'failed';

export interface ApkVerifyResult {
  status: ApkVerifyStatus;
  /** 文件实际大小（字节）。 */
  size: number;
  /** 文件实际 SHA-256（算出 hash 时才有）。 */
  sha256?: string;
  /** 失败 / 未校验的原因（用户可见文案）。 */
  reason?: string;
}

// __SHA256_BEGIN__
// 不引入新依赖的 SHA-256 实现（标准 FIPS 180-4 算法），用于对下载的 APK 文件字节算 hash。
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function sha256Rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function sha256Hex(data: Uint8Array): string {
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const bitLen = data.length * 8;
  // 补位：原文 + 0x80 + 若干 0x00 + 8 字节大端长度，总长为 64 的倍数。
  const paddedLength = (((data.length + 9 + 63) >> 6) << 6);
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] = 0x80;
  const high = Math.floor(bitLen / 0x100000000);
  const low = bitLen >>> 0;
  padded[paddedLength - 8] = (high >>> 24) & 0xff;
  padded[paddedLength - 7] = (high >>> 16) & 0xff;
  padded[paddedLength - 6] = (high >>> 8) & 0xff;
  padded[paddedLength - 5] = high & 0xff;
  padded[paddedLength - 4] = (low >>> 24) & 0xff;
  padded[paddedLength - 3] = (low >>> 16) & 0xff;
  padded[paddedLength - 2] = (low >>> 8) & 0xff;
  padded[paddedLength - 1] = low & 0xff;
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let t = 0; t < 16; t++) {
      w[t] =
        (padded[offset + t * 4] << 24) |
        (padded[offset + t * 4 + 1] << 16) |
        (padded[offset + t * 4 + 2] << 8) |
        padded[offset + t * 4 + 3];
    }
    for (let t = 16; t < 64; t++) {
      const s0 = sha256Rotr(w[t - 15], 7) ^ sha256Rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = sha256Rotr(w[t - 2], 17) ^ sha256Rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let t = 0; t < 64; t++) {
      const s1 = sha256Rotr(e, 6) ^ sha256Rotr(e, 11) ^ sha256Rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[t] + w[t]) | 0;
      const s0 = sha256Rotr(a, 2) ^ sha256Rotr(a, 13) ^ sha256Rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((x) => (x >>> 0).toString(16).padStart(8, '0'))
    .join('');
}
// __SHA256_END__

function base64ToBytes(base64: string): Uint8Array {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const lookup = new Map<string, number>();
  for (let i = 0; i < chars.length; i++) {
    lookup.set(chars[i], i);
  }
  const clean = base64.replace(/[^A-Za-z0-9+/=]/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const a = lookup.get(clean[i]) ?? 0;
    const b = lookup.get(clean[i + 1]) ?? 0;
    const c = clean[i + 2] === '=' ? 0 : lookup.get(clean[i + 2]) ?? 0;
    const d = clean[i + 3] === '=' ? 0 : lookup.get(clean[i + 3]) ?? 0;
    bytes.push((a << 2) | (b >> 4));
    if (clean[i + 2] !== '=') {
      bytes.push(((b & 0x0f) << 4) | (c >> 2));
    }
    if (clean[i + 3] !== '=') {
      bytes.push(((c & 0x03) << 6) | d);
    }
  }
  return new Uint8Array(bytes);
}

/**
 * 对 APK 文件算 SHA-256（小写 hex）。
 * 直接用本文件上面不依赖新包的内置 SHA-256 实现对文件字节算 hash。
 * 说明：expo-crypto（SDK 51）只提供 digestStringAsync（字符串 hash），无法直接
 * 对 APK 文件字节算 hash，所以不走它；动态 import 在本项目 tsconfig（module
 * 为 es2015 风格）下也不被支持，故删除该探测分支。服务端仍需在更新接口下发
 * sha256 字段，校验逻辑见 verifyDownloadedApk。
 */
async function computeFileSha256(fileUri: string): Promise<string> {
  const base64 = await FileSystem.readAsStringAsync(fileUri, {
    encoding: FileSystem.EncodingType.Base64,
  });
  return sha256Hex(base64ToBytes(base64));
}

/**
 * 只在 Android 平台使用的常量（iOS 不会走到下载/安装流程）
 */
const ANDROID_MIME_TYPE = 'application/vnd.android.package-archive';

class UpdateService {
  private static instance: UpdateService;
  static getInstance(): UpdateService {
    if (!UpdateService.instance) {
      UpdateService.instance = new UpdateService();
    }
    return UpdateService.instance;
  }

  /** --------------------------------------------------------------
   *  1️⃣ 远程版本检查（保持不变，只是把 fetch 包装成 async/await）
   * --------------------------------------------------------------- */
  async checkVersion(): Promise<VersionInfo> {
    const maxRetries = 3;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10_000);
        const response = await fetch(UPDATE_CONFIG.GITHUB_RAW_URL, {
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const remotePackage = await response.json();
        const remoteVersion = remotePackage.version as string;
        // 更新接口如同时下发 hash / 大小字段则一并带回（当前 package.json 未下发，
        // 字段为 undefined，下载后走“未提供校验值”的明确提示分支，见 verifyDownloadedApk）。
        const expectedSha256 = (
          remotePackage.sha256 ?? remotePackage.apkSha256 ?? remotePackage.apk_sha256
        ) as string | undefined;
        const expectedSizeRaw =
          remotePackage.apkSize ?? remotePackage.fileSize ?? remotePackage.size;
        const expectedSize =
          typeof expectedSizeRaw === 'number' ? expectedSizeRaw : undefined;
        if (!expectedSha256) {
          logger.warn(
            '更新接口未提供安装包校验值（sha256）：下载后只能校验文件大小，无法做 hash 校验',
          );
        }
        return {
          version: remoteVersion,
          downloadUrl: UPDATE_CONFIG.getDownloadUrl(remoteVersion),
          expectedSha256,
          expectedSize,
        };
      } catch (e) {
        logger.warn(`checkVersion attempt ${attempt}/${maxRetries}`, e);
        if (attempt === maxRetries) {
          Toast.show({
            type: 'error',
            text1: '检查更新失败',
            text2: '无法获取版本信息，请检查网络',
          });
          throw e;
        }
        // 指数退避
        await new Promise(r => setTimeout(r, 2_000 * attempt));
      }
    }
    // 这句永远走不到，仅为 TypeScript 报错
    throw new Error('Unexpected');
  }

  /** --------------------------------------------------------------
   *  2.5 安装包校验（下载完成后、安装前调用）
   *  - 文件必须存在且大小 > 0；服务端声明了大小时必须一致，否则删除并判失败。
   *  - 有 expectedSha256 时先验 hash：一致才放行；不一致删除文件并判失败。
   *  - 无 expectedSha256 时绝不静默跳过：返回 unverified-no-hash，调用方
   *    必须明确提示用户“未提供安装包校验值”（日志 + Toast），只凭大小放行。
   * --------------------------------------------------------------- */
  async verifyDownloadedApk(
    fileUri: string,
    options?: { expectedSha256?: string; expectedSize?: number },
  ): Promise<ApkVerifyResult> {
    const info = await FileSystem.getInfoAsync(fileUri);
    const size = info.exists ? info.size ?? 0 : 0;
    if (!info.exists || size <= 0) {
      return { status: 'failed', size, reason: '安装包文件不存在或为空' };
    }
    if (options?.expectedSize != null && size !== options.expectedSize) {
      await this.deleteFileQuietly(fileUri);
      return {
        status: 'failed',
        size,
        reason: `安装包大小不一致（实际 ${size} 字节，服务端声明 ${options.expectedSize} 字节），文件已删除`,
      };
    }
    const expected = options?.expectedSha256?.trim().toLowerCase();
    if (!expected) {
      logger.warn(
        '未提供安装包校验值（sha256），仅校验了文件大小/完整性，未做 hash 校验',
      );
      return {
        status: 'unverified-no-hash',
        size,
        reason: '未提供安装包校验值',
      };
    }
    let actual: string;
    try {
      actual = await computeFileSha256(fileUri);
    } catch (e) {
      logger.warn('计算安装包 SHA-256 失败', e);
      await this.deleteFileQuietly(fileUri);
      return { status: 'failed', size, reason: '无法计算安装包校验值，文件已删除' };
    }
    if (actual !== expected) {
      await this.deleteFileQuietly(fileUri);
      return {
        status: 'failed',
        size,
        sha256: actual,
        reason: '安装包校验失败（SHA-256 不一致），文件已删除',
      };
    }
    logger.debug(`APK SHA-256 校验通过: ${actual}`);
    return { status: 'verified', size, sha256: actual };
  }

  private async deleteFileQuietly(fileUri: string): Promise<void> {
    try {
      await FileSystem.deleteAsync(fileUri, { idempotent: true });
    } catch (e) {
      logger.warn('删除校验失败的安装包失败', e);
    }
  }

  /** --------------------------------------------------------------
   *  2️⃣ 清理旧的 APK 文件（使用 expo-file-system 的 API）
   * --------------------------------------------------------------- */
  private async cleanOldApkFiles(): Promise<void> {
    try {
      const dirUri = FileSystem.documentDirectory; // e.g. file:///data/user/0/.../files/
      if (!dirUri) {
        throw new Error('Document directory is not available');
      }
      const listing = await FileSystem.readDirectoryAsync(dirUri);
      const apkFiles = listing.filter(name => name.startsWith('OrionTV_v') && name.endsWith('.apk'));

      if (apkFiles.length <= 2) return;

      const sorted = apkFiles.sort((a, b) => {
        const numA = parseInt(a.replace(/[^0-9]/g, ''), 10);
        const numB = parseInt(b.replace(/[^0-9]/g, ''), 10);
        return numB - numA; // 倒序（最新在前）
      });

      const stale = sorted.slice(2); // 保留最新的两个
      for (const file of stale) {
        const path = `${dirUri}${file}`;
        try {
          await FileSystem.deleteAsync(path, { idempotent: true });
          logger.debug(`Deleted old APK: ${file}`);
        } catch (e) {
          logger.warn(`Failed to delete ${file}`, e);
        }
      }
    } catch (e) {
      logger.warn('cleanOldApkFiles error', e);
    }
  }

  /** --------------------------------------------------------------
   *  3️⃣ 下载 APK（使用 expo-file-system 的下载 API）
   * --------------------------------------------------------------- */
  async downloadApk(
    url: string,
    onProgress?: (percent: number) => void,
    // 校验参数：由调用方把 checkVersion() 返回的 expectedSha256 / expectedSize 传入。
    // 不传时走“未提供校验值”分支（明确提示，仅校验大小），绝不静默安装。
    options?: { expectedSha256?: string; expectedSize?: number },
  ): Promise<string> {
    const maxRetries = 3;
    await this.cleanOldApkFiles();

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const timestamp = Date.now();
        const fileName = `OrionTV_v${timestamp}.apk`;
        const fileUri = `${FileSystem.documentDirectory}${fileName}`;

        // expo-file-system 把下载进度回调参数统一为 `{totalBytesWritten, totalBytesExpectedToWrite}`
        const downloadResumable = FileSystem.createDownloadResumable(
          url,
          fileUri,
          {
            // Android 需要在 AndroidManifest 中声明 INTERNET、WRITE_EXTERNAL_STORAGE (API 33+ 使用 MANAGE_EXTERNAL_STORAGE)
            // 这里不使用系统下载管理器，因为我们想自己控制进度回调。
          },
          progress => {
            if (onProgress && progress.totalBytesExpectedToWrite) {
              const percent = Math.floor(
                (progress.totalBytesWritten / progress.totalBytesExpectedToWrite) * 100,
              );
              onProgress(percent);
            }
          },
        );

        const result = await downloadResumable.downloadAsync();
        if (result && result.uri) {
          // 下载完成先校验，hash 一致（或无 hash 但大小正常且已明确提示）才返回给安装流程。
          const verifyResult = await this.verifyDownloadedApk(result.uri, options);
          if (verifyResult.status === 'failed') {
            Toast.show({
              type: 'error',
              text1: '安装包校验失败',
              text2: verifyResult.reason ?? '请重试',
            });
            throw new Error(verifyResult.reason ?? '安装包校验失败');
          }
          if (verifyResult.status === 'unverified-no-hash') {
            Toast.show({
              type: 'info',
              text1: '提示',
              text2: '未提供安装包校验值，仅校验文件大小',
            });
          }
          logger.debug(`APK downloaded to ${result.uri}`);
          return result.uri;
        } else {
          throw new Error('Download failed: No URI available');
        }
      } catch (e) {
        // 校验失败不是网络问题，不重试下载（重下同一份包结果一样）。
        if (
          e instanceof Error &&
          (e.message.includes('校验') ||
            e.message.includes('大小不一致') ||
            e.message.includes('不存在或为空'))
        ) {
          throw e;
        }
        logger.warn(`downloadApk attempt ${attempt}/${maxRetries}`, e);
        if (attempt === maxRetries) {
          Toast.show({
            type: 'error',
            text1: '下载失败',
            text2: 'APK 下载出现错误，请检查网络',
          });
          throw e;
        }
        // 指数退避
        await new Promise(r => setTimeout(r, 3_000 * attempt));
      }
    }
    // 同上，理论不会到这里
    throw new Error('Download failed');
  }

  /** --------------------------------------------------------------
   *  4️⃣ 安装 APK（只在 Android 可用，使用 expo-intent-launcher）
   * --------------------------------------------------------------- */
  async installApk(fileUri: string): Promise<void> {
    // ① 先确认文件存在且非空（安装前的最后一道完整性检查）
    const fileInfo = await FileSystem.getInfoAsync(fileUri);
    if (!fileInfo.exists) {
      throw new Error(`APK not found at ${fileUri}`);
    }
    if (fileInfo.size === 0) {
      throw new Error('安装包文件为空，拒绝安装');
    }

    // ② 把 file:// 转成 content://，Expo‑FileSystem 已经实现了 FileProvider
    const contentUri = await FileSystem.getContentUriAsync(fileUri);

    // ③ 只在 Android 里执行
    if (Platform.OS === 'android') {
      try {
        // FLAG_ACTIVITY_NEW_TASK = 0x10000000 (1)
        // FLAG_GRANT_READ_URI_PERMISSION = 0x00000010
        const flags = 1 | 0x00000010;   // 1 | 16

        await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
          data: contentUri,          // 必须是 content://
          type: ANDROID_MIME_TYPE,   // application/vnd.android.package-archive
          flags,
        });
      } catch (e: unknown) {
        // 统一错误提示
        const message = e instanceof Error ? e.message : "";
        if (message.includes('Activity not found')) {
          Toast.show({
            type: 'error',
            text1: '安装失败',
            text2: '系统没有找到可以打开 APK 的应用，请检查系统设置',
          });
        } else if (message.includes('permission')) {
          Toast.show({
            type: 'error',
            text1: '安装失败',
            text2: '请在设置里允许“未知来源”安装',
          });
        } else {
          Toast.show({
            type: 'error',
            text1: '安装失败',
            text2: '未知错误，请稍后重试',
          });
        }
        throw e;
      }
    } else {
      // iOS 设备不支持直接安装 APK
      Toast.show({
        type: 'error',
        text1: '安装失败',
        text2: 'iOS 设备无法直接安装 APK',
      });
      throw new Error('APK install not supported on iOS');
    }
  }

  /** --------------------------------------------------------------
   *  5️⃣ 版本比对工具（保持原来的实现）
   * --------------------------------------------------------------- */
  compareVersions(v1: string, v2: string): number {
    const p1 = v1.split('.').map(Number);
    const p2 = v2.split('.').map(Number);
    for (let i = 0; i < Math.max(p1.length, p2.length); i++) {
      const n1 = p1[i] ?? 0;
      const n2 = p2[i] ?? 0;
      if (n1 > n2) return 1;
      if (n1 < n2) return -1;
    }
    return 0;
  }
  getCurrentVersion(): string {
    return currentVersion;
  }
  isUpdateAvailable(remoteVersion: string): boolean {
    return this.compareVersions(remoteVersion, currentVersion) > 0;
  }
}

/* 单例导出 */
export default UpdateService.getInstance();
