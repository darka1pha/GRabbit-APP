import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getVersion: () => '1.5.1', isPackaged: false, quit: vi.fn() },
  shell: { openPath: vi.fn() },
}));

vi.mock('electron-updater', () => ({
  autoUpdater: {
    autoDownload: false,
    autoInstallOnAppQuit: true,
    logger: null,
    on: vi.fn(),
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn(),
  },
}));

import { normalizeReleaseNotes, selectPlatformAsset } from '../src/main/updater';

describe('normalizeReleaseNotes', () => {
  it('returns plain markdown strings trimmed', () => {
    expect(normalizeReleaseNotes('  ## Highlights\n- Faster downloads  ')).toBe('## Highlights\n- Faster downloads');
  });

  it('flattens multi-release note arrays with headings', () => {
    const out = normalizeReleaseNotes([
      { version: '1.5.1', note: '- Fixed thumbnail layout' },
      { version: '1.5.0', note: '- Redesigned UI' },
    ]);
    expect(out).toContain('### v1.5.1');
    expect(out).toContain('- Fixed thumbnail layout');
    expect(out).toContain('### v1.5.0');
  });

  it('converts HTML release notes to readable markdown lines', () => {
    const html = '<h3>What&#39;s New</h3><ul><li>Added <b>winget</b> &amp; Homebrew</li><li>Fixed bug</li></ul>';
    const out = normalizeReleaseNotes(html);
    expect(out).toContain("### What's New");
    expect(out).toContain('- Added winget & Homebrew');
    expect(out).toContain('- Fixed bug');
    expect(out).not.toContain('<li>');
  });

  it('returns undefined for empty input', () => {
    expect(normalizeReleaseNotes('')).toBeUndefined();
    expect(normalizeReleaseNotes('   ')).toBeUndefined();
    expect(normalizeReleaseNotes(null)).toBeUndefined();
  });
});

describe('selectPlatformAsset', () => {
  const assets = [
    { name: 'GRabbit-1.5.1-portable.exe', browser_download_url: 'https://example.com/portable.exe' },
    { name: 'GRabbit-Setup-1.5.1.exe', browser_download_url: 'https://example.com/setup.exe' },
    { name: 'GRabbit-1.5.1-arm64.dmg', browser_download_url: 'https://example.com/arm64.dmg' },
    { name: 'GRabbit-1.5.1-x64.dmg', browser_download_url: 'https://example.com/x64.dmg' },
    { name: 'GRabbit-1.5.1-x86_64.AppImage', browser_download_url: 'https://example.com/linux.AppImage' },
    { name: 'GRabbit-1.5.1-amd64.deb', browser_download_url: 'https://example.com/linux.deb' },
  ];

  it('prefers non-portable Setup exe on Windows', () => {
    expect(selectPlatformAsset(assets, 'win32', 'x64')?.name).toBe('GRabbit-Setup-1.5.1.exe');
  });

  it('selects matching arch DMG on macOS', () => {
    expect(selectPlatformAsset(assets, 'darwin', 'arm64')?.name).toBe('GRabbit-1.5.1-arm64.dmg');
    expect(selectPlatformAsset(assets, 'darwin', 'x64')?.name).toBe('GRabbit-1.5.1-x64.dmg');
  });

  it('prefers AppImage on Linux with deb fallback', () => {
    expect(selectPlatformAsset(assets, 'linux', 'x64')?.name).toBe('GRabbit-1.5.1-x86_64.AppImage');
    const debOnly = assets.filter((a) => !a.name.endsWith('.AppImage'));
    expect(selectPlatformAsset(debOnly, 'linux', 'x64')?.name).toBe('GRabbit-1.5.1-amd64.deb');
  });
});
