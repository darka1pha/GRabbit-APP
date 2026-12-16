import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ffmpegAssetsForPlatform,
  parseSha256Sums,
  verifySha256,
  ytDlpAssetForPlatform,
} from '../../scripts/fetch-binaries.mjs';

describe('fetch-binaries helpers', () => {
  describe('ytDlpAssetForPlatform', () => {
    it('selects the right asset and binary name for supported platforms and architectures', () => {
      expect(ytDlpAssetForPlatform('win32', 'x64')).toEqual({
        assetName: 'yt-dlp.exe',
        binaryName: 'yt-dlp.exe',
      });
      expect(ytDlpAssetForPlatform('darwin', 'arm64')).toEqual({
        assetName: 'yt-dlp_macos',
        binaryName: 'yt-dlp',
      });
      expect(ytDlpAssetForPlatform('linux', 'x64')).toEqual({
        assetName: 'yt-dlp_linux',
        binaryName: 'yt-dlp',
      });
      expect(ytDlpAssetForPlatform('linux', 'arm64')).toEqual({
        assetName: 'yt-dlp_linux_aarch64',
        binaryName: 'yt-dlp',
      });
    });

    it('rejects unsupported platforms or architectures', () => {
      expect(() => ytDlpAssetForPlatform('freebsd', 'x64')).toThrow(/Unsupported platform/);
      expect(() => ytDlpAssetForPlatform('linux', 'ia32')).toThrow(/Unsupported CPU architecture/);
    });
  });

  describe('ffmpegAssetsForPlatform', () => {
    it('selects static archive descriptors for win32, linux, and darwin', () => {
      const win = ffmpegAssetsForPlatform('win32', 'x64');
      expect(win.binaryExt).toBe('.exe');
      expect(win.archives[0].binaries).toEqual(['ffmpeg.exe', 'ffprobe.exe']);

      const linuxArm = ffmpegAssetsForPlatform('linux', 'arm64');
      expect(linuxArm.binaryExt).toBe('');
      expect(linuxArm.archives[0].url).toContain('linuxarm64');

      const mac = ffmpegAssetsForPlatform('darwin', 'arm64');
      expect(mac.archives).toHaveLength(2);
      expect(mac.archives.map((a) => a.binaries[0])).toEqual(['ffmpeg', 'ffprobe']);
    });

    it('rejects unsupported platforms or architectures', () => {
      expect(() => ffmpegAssetsForPlatform('sunos', 'x64')).toThrow(/Unsupported platform/);
      expect(() => ffmpegAssetsForPlatform('darwin', 'ppc64')).toThrow(/Unsupported CPU architecture/);
    });
  });

  describe('parseSha256Sums', () => {
    it('parses standard, binary-mode (*), and ./ prefixed checksum lines while ignoring noise', () => {
      const hashA = 'a'.repeat(64);
      const hashB = 'B'.repeat(64);
      const hashC = '0123456789abcdef'.repeat(4);

      const content = [
        '# yt-dlp release checksums',
        '',
        `${hashA}  yt-dlp.exe`,
        `${hashB} *./yt-dlp_linux`,
        `${hashC}  yt-dlp_macos`,
        'not-a-valid-line',
        'deadbeef  too-short.bin',
      ].join('\n');

      const map = parseSha256Sums(content);
      expect(map.get('yt-dlp.exe')).toBe(hashA);
      expect(map.get('yt-dlp_linux')).toBe('b'.repeat(64));
      expect(map.get('yt-dlp_macos')).toBe(hashC);
      expect(map.has('too-short.bin')).toBe(false);
      expect(map.size).toBe(3);
    });
  });

  describe('verifySha256', () => {
    it('passes when the buffer matches the expected SHA-256 digest', () => {
      const data = Buffer.from('standalone-yt-dlp-binary');
      const expected = createHash('sha256').update(data).digest('hex').toUpperCase();
      expect(verifySha256(data, expected, 'yt-dlp.exe')).toBe(expected.toLowerCase());
    });

    it('fails closed on checksum mismatch or invalid expected hash', () => {
      const data = Buffer.from('tampered-binary');
      expect(() => verifySha256(data, '0'.repeat(64), 'yt-dlp.exe')).toThrow(/SHA-256 mismatch/);
      expect(() => verifySha256(data, '', 'yt-dlp.exe')).toThrow(/missing or invalid/);
      expect(() => verifySha256(data, 'not-hex', 'yt-dlp.exe')).toThrow(/missing or invalid/);
    });
  });
});
