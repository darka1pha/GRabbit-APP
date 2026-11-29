// Renders the GRabbit desktop icons (PNG + multi-size ICO) and the browser extension
// icons from the shared vector source, assets/icon/grabbit.svg.
// Usage: node scripts/make-icon.mjs  (or `pnpm icons` at the repo root for every target)
import { makeIcons } from '../../../scripts/make-icons.mjs';

makeIcons(['desktop', 'extension']);
