import { createWriteStream, existsSync, mkdirSync, copyFileSync, unlinkSync } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { BotContext } from '../context.js';
import { getConfig, resolveTempDir } from '../../config/env.js';
import { logger } from '../../observability/logger.js';

export const MAX_TELEGRAM_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const TELEGRAM_DOWNLOAD_TIMEOUT_MS = 60_000;

export interface DownloadedTelegramMedia {
  filePath: string;
  cleanup: () => void;
}

export async function downloadTelegramMediaFile(
  ctx: BotContext,
  fileId: string,
  preferredExt = 'tmp'
): Promise<DownloadedTelegramMedia> {
  const config = getConfig();
  const fileInfo = await ctx.api.getFile(fileId);
  const rawPath = fileInfo.file_path;

  if (!rawPath) {
    throw new Error('Telegram API returned empty file_path for getFile');
  }

  const tempDir = resolveTempDir();
  mkdirSync(tempDir, { recursive: true });
  const id = randomBytes(4).toString('hex');
  const targetPath = join(tempDir, `tg_media_${id}.${preferredExt}`);

  const cleanup = () => {
    try {
      if (existsSync(targetPath)) unlinkSync(targetPath);
    } catch {}
  };

  // 1. Direct local filesystem access (Local Bot API)
  if (existsSync(rawPath)) {
    try {
      copyFileSync(rawPath, targetPath);
      return { filePath: targetPath, cleanup };
    } catch (err) {
      logger.debug({ err, rawPath }, 'Failed direct copy from rawPath, trying mapped/HTTP');
    }
  }

  // 2. Check mapped local volume path
  const relativePath = rawPath
    .replace(/^\/var\/lib\/telegram-bot-api\/[^/]+\//, '')
    .replace(/^\/+/, '');
  const mappedPath = join('/var/lib/telegram-bot-api', config.BOT_TOKEN, relativePath);

  if (existsSync(mappedPath)) {
    try {
      copyFileSync(mappedPath, targetPath);
      return { filePath: targetPath, cleanup };
    } catch {}
  }

  // 3. HTTP Download from TELEGRAM_API_ROOT or official Telegram API
  const apiRoot = (config.TELEGRAM_API_ROOT || 'https://api.telegram.org').replace(/\/$/, '');
  const downloadUrl = `${apiRoot}/file/bot${config.BOT_TOKEN}/${relativePath}`;

  logger.debug({ apiRoot, relativePath, targetPath }, 'Downloading Telegram media via HTTP');

  const response = await fetch(downloadUrl, {
    signal: AbortSignal.timeout(TELEGRAM_DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    throw new Error(`Failed to download Telegram media file (HTTP ${response.status})`);
  }

  const contentLength = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_TELEGRAM_DOWNLOAD_BYTES) {
    throw new Error(
      `Telegram media file exceeds ${Math.round(MAX_TELEGRAM_DOWNLOAD_BYTES / (1024 * 1024))} MB limit`
    );
  }

  let bytesRead = 0;
  const byteLimiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytesRead += chunk.length;
      if (bytesRead > MAX_TELEGRAM_DOWNLOAD_BYTES) {
        callback(
          new Error(
            `Telegram media file exceeds ${Math.round(MAX_TELEGRAM_DOWNLOAD_BYTES / (1024 * 1024))} MB limit`
          )
        );
        return;
      }
      callback(null, chunk);
    },
  });

  try {
    const fileStream = createWriteStream(targetPath);
    await pipeline(response.body, byteLimiter, fileStream);
  } catch (err) {
    cleanup();
    throw err;
  }

  return { filePath: targetPath, cleanup };
}
