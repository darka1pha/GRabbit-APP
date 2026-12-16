import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseShazamTrack, type RawShazamResult, type RecognizedTrack as CoreRecognizedTrack } from '@grabbit/core';
import {
  createShazamSignatures,
  queryShazam,
  s16leToSamples,
  type ShazamSignature,
} from '@grabbit/core/media/shazam-signature';
import { FFmpegRunner } from '../media/ffmpeg-runner.js';
import { resolveTempDir } from '../../config/env.js';
import { logger } from '../../observability/logger.js';

export interface RecognizedTrack extends CoreRecognizedTrack {
  raw?: RawShazamResult;
}

export type ShazamQueryFn = (
  signature: ShazamSignature,
  options?: { language?: string; timezone?: string; signal?: AbortSignal }
) => Promise<RawShazamResult | null>;

export class MusicRecognizer {
  private queryFn: ShazamQueryFn;
  private ffmpeg: FFmpegRunner;

  constructor(queryFn?: ShazamQueryFn, ffmpegRunner?: FFmpegRunner) {
    this.queryFn = queryFn || queryShazam;
    this.ffmpeg = ffmpegRunner || new FFmpegRunner();
  }

  /**
   * Identifies music from an audio or video file.
   * Decodes an audio snippet to 16 kHz mono s16le PCM via FFmpeg, computes Shazam acoustic
   * signatures using `@grabbit/core/media/shazam-signature`, and queries Shazam's discovery API.
   */
  public async identifyMedia(
    inputPath: string,
    options?: {
      sampleStartSeconds?: number;
      sampleDurationSeconds?: number;
      locale?: string;
      signal?: AbortSignal;
    }
  ): Promise<RecognizedTrack | null> {
    if (!existsSync(inputPath)) {
      logger.warn({ inputPath }, 'Media file does not exist for recognition');
      return null;
    }

    const tempDir = resolveTempDir();
    mkdirSync(tempDir, { recursive: true });
    const sampleId = randomBytes(4).toString('hex');
    const samplePath = join(tempDir, `shazam_sample_${sampleId}.pcm`);

    try {
      const startSec = options?.sampleStartSeconds ?? 0;
      const durationSec = options?.sampleDurationSeconds ?? 15;

      logger.debug(
        { inputPath, samplePath, startSec, durationSec },
        'Decoding 16kHz mono PCM snippet for Shazam recognition'
      );

      await this.ffmpeg.extractAudioSampleForRecognition(
        inputPath,
        samplePath,
        { startSeconds: startSec, durationSeconds: durationSec },
        options?.signal
      );

      if (!existsSync(samplePath)) {
        logger.warn({ inputPath, samplePath }, 'FFmpeg did not produce PCM sample for recognition');
        return null;
      }

      const pcmBytes = readFileSync(samplePath);
      if (pcmBytes.length < 2) {
        logger.info({ inputPath }, 'PCM audio sample is empty; skipping Shazam lookup');
        return null;
      }

      const samples = s16leToSamples(pcmBytes);
      const signatures = createShazamSignatures(samples);
      const locale = options?.locale || 'en-US';

      for (const signature of signatures) {
        const result = await this.queryFn(signature, {
          language: locale,
          signal: options?.signal,
        });
        if (!result) continue;

        const parsed = parseShazamTrack(result);
        if (!parsed) continue;

        const recognized: RecognizedTrack = {
          ...parsed,
          raw: result,
        };

        logger.info(
          { title: recognized.title, artist: recognized.artist, album: recognized.album },
          'Song successfully recognized'
        );

        return recognized;
      }

      logger.info({ inputPath }, 'No music match recognized by Shazam');
      return null;
    } catch (err) {
      logger.error({ err, inputPath }, 'Error occurred during music recognition');
      return null;
    } finally {
      try {
        if (existsSync(samplePath)) {
          unlinkSync(samplePath);
        }
      } catch {}
    }
  }
}
