// Generates every GRabbit icon (desktop, mobile, extension, docs) from the single
// vector source at assets/icon/grabbit.svg.
//
//   pnpm icons                                  # everything
//   node scripts/make-icons.mjs mobile docs     # only some targets
//
// The per-app scripts (apps/desktop/scripts/make-icon.mjs,
// apps/mobile/scripts/make-assets.mjs, packages/extension/scripts/make-icons.mjs)
// call makeIcons() with their own targets so CI and the existing package
// scripts keep working unchanged.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = join(repoRoot, 'assets', 'icon', 'grabbit.svg');
const NS = 'xmlns="http://www.w3.org/2000/svg"';

function part(svg, pattern, name) {
  const match = svg.match(pattern);
  if (!match) throw new Error(`${relative(repoRoot, SOURCE)}: could not find ${name}`);
  return match[0];
}

/** Builds the SVG variants every output is rendered from. */
function variants() {
  const source = readFileSync(SOURCE, 'utf8');
  const defs = part(source, /<defs>[\s\S]*?<\/defs>/, '<defs>');
  const tile = part(source, /<rect id="tile"[^>]*\/>/, '#tile');
  const mark = part(source, /<g id="mark"[\s\S]*?<\/g>/, '#mark');
  const whiteMark = mark.replace(/fill="#[0-9a-fA-F]{3,8}"/, 'fill="#ffffff"');
  const icon = `${defs}${tile}${mark}`;

  return {
    // The rounded tile with the rabbit: app icons, favicons, docs
    icon: `<svg ${NS} viewBox="0 0 100 100">${icon}</svg>`,
    // Android adaptive icon foreground: the rabbit alone on a 108dp canvas, sized so
    // its farthest point (the back ear tip, ~50 units from its centre) stays inside
    // the 66dp safe circle that every launcher mask keeps.
    foreground: `<svg ${NS} viewBox="-34.5 -36 168 168">${mark}</svg>`,
    // Android adaptive icon background: the tile gradient, full bleed (the launcher masks it)
    background: `<svg ${NS} viewBox="0 0 100 100">${defs}<rect width="100" height="100" fill="url(#bg)"/></svg>`,
    // Single-colour silhouettes: Android notification small icon and themed (monochrome) icon
    notification: `<svg ${NS} viewBox="3.5 2 92 92">${whiteMark}</svg>`,
    monochrome: `<svg ${NS} viewBox="-34.5 -36 168 168">${whiteMark}</svg>`,
    // Splash: the icon at ~40% width in a transparent square, shown with resizeMode "contain"
    splash: `<svg ${NS} viewBox="0 0 250 250"><svg x="75" y="75" width="100" height="100" viewBox="0 0 100 100">${icon}</svg></svg>`,
  };
}

function renderPng(svg, size) {
  return new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng();
}

/** Multi-size Windows .ico with PNG-compressed entries (Vista and later). */
function encodeIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const entries = [];
  let offset = 6 + images.length * 16;
  for (const { size, png } of images) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry.writeUInt16LE(1, 4); // colour planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += png.length;
  }
  return Buffer.concat([header, ...entries, ...images.map((image) => image.png)]);
}

const desktop = join(repoRoot, 'apps', 'desktop');
const mobileAssets = join(repoRoot, 'apps', 'mobile', 'assets');
const extensionIcons = join(repoRoot, 'packages', 'extension', 'icons');

/** target -> [output path, variant, size] (size 'ico' writes a multi-size .ico) */
const TARGETS = {
  desktop: [
    // electron-builder buildResources (gitignored, rebuilt by `pnpm --filter grabbit-desktop dist`)
    [join(desktop, 'build', 'icon.png'), 'icon', 512],
    [join(desktop, 'build', 'icon.ico'), 'icon', 'ico'],
    // Window, tray and notification icon at runtime (copied via extraResources)
    [join(desktop, 'resources', 'icon.png'), 'icon', 256],
    [join(desktop, 'src', 'renderer', 'src', 'assets', 'icon.png'), 'icon', 64],
  ],
  mobile: [
    [join(mobileAssets, 'icon.png'), 'icon', 1024],
    [join(mobileAssets, 'adaptive-icon.png'), 'foreground', 1024],
    [join(mobileAssets, 'adaptive-icon-background.png'), 'background', 1024],
    [join(mobileAssets, 'monochrome-icon.png'), 'monochrome', 1024],
    [join(mobileAssets, 'notification-icon.png'), 'notification', 96],
    [join(mobileAssets, 'splash.png'), 'splash', 1024],
    [join(mobileAssets, 'favicon.png'), 'icon', 48],
  ],
  extension: [16, 32, 48, 128].map((size) => [join(extensionIcons, `icon-${size}.png`), 'icon', size]),
  docs: [[join(repoRoot, 'docs', 'icon.png'), 'icon', 512]],
};

const ICO_SIZES = [256, 128, 64, 48, 32, 24, 16];

export function makeIcons(targets = Object.keys(TARGETS)) {
  const svgs = variants();
  for (const target of targets) {
    const outputs = TARGETS[target];
    if (!outputs) throw new Error(`Unknown icon target "${target}" (use: ${Object.keys(TARGETS).join(', ')})`);
    for (const [path, variant, size] of outputs) {
      mkdirSync(dirname(path), { recursive: true });
      const data =
        size === 'ico'
          ? encodeIco(ICO_SIZES.map((s) => ({ size: s, png: renderPng(svgs[variant], s) })))
          : renderPng(svgs[variant], size);
      writeFileSync(path, data);
      const label = size === 'ico' ? ICO_SIZES.join('/') : `${size}x${size}`;
      console.log(`wrote ${relative(repoRoot, path)} (${label})`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const requested = process.argv.slice(2);
  makeIcons(requested.length ? requested : undefined);
}
