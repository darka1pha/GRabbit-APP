// Generates the GRabbit mobile assets (icon, Android adaptive foreground/background,
// monochrome and notification icons, splash, favicon) from the shared vector source,
// assets/icon/grabbit.svg. Run by CI before `expo prebuild`.
import { makeIcons } from '../../../scripts/make-icons.mjs';

makeIcons(['mobile']);
