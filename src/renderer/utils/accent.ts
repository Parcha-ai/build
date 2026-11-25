/**
 * App accent colour (Settings → General → Accent colour).
 *
 * The accent is two CSS variables on :root, as space-separated RGB channels so
 * Tailwind's `bg-accent/60` opacity modifiers keep working:
 *   --accent-rgb       solid accent (buttons, rings, selection)
 *   --accent-text-rgb  lighter tint for accent text on dark ink
 * The choice persists in app settings (`accentColor`) and is mirrored to
 * localStorage so the first paint already uses it.
 */
export type AccentColorId = 'blue' | 'coral' | 'orange' | 'yellow' | 'green' | 'teal' | 'purple' | 'pink';

export interface AccentColorOption {
  id: AccentColorId;
  label: string;
  /** Solid accent, "r g b". */
  rgb: string;
  /** Lighter text tint, "r g b". */
  textRgb: string;
}

export const ACCENT_COLORS: AccentColorOption[] = [
  { id: 'blue', label: 'Default', rgb: '76 154 255', textRgb: '141 187 255' },
  { id: 'coral', label: 'Coral', rgb: '255 122 92', textRgb: '255 168 148' },
  { id: 'orange', label: 'Orange', rgb: '255 149 0', textRgb: '255 190 110' },
  { id: 'yellow', label: 'Yellow', rgb: '235 190 40', textRgb: '245 214 120' },
  { id: 'green', label: 'Green', rgb: '52 190 100', textRgb: '126 226 160' },
  { id: 'teal', label: 'Teal', rgb: '32 190 190', textRgb: '120 222 222' },
  { id: 'purple', label: 'Purple', rgb: '160 110 255', textRgb: '198 168 255' },
  { id: 'pink', label: 'Pink', rgb: '245 98 170', textRgb: '250 160 205' },
];

export const DEFAULT_ACCENT: AccentColorId = 'blue';
const STORAGE_KEY = 'build.accentColor';

export function accentOption(id: string | undefined | null): AccentColorOption {
  return ACCENT_COLORS.find((option) => option.id === id) || ACCENT_COLORS[0];
}

export function applyAccentColor(id: string | undefined | null): AccentColorId {
  const option = accentOption(id);
  const root = document.documentElement;
  root.style.setProperty('--accent-rgb', option.rgb);
  root.style.setProperty('--accent-text-rgb', option.textRgb);
  root.dataset.accent = option.id;
  try { localStorage.setItem(STORAGE_KEY, option.id); } catch { /* storage unavailable */ }
  return option.id;
}

/** Apply the cached choice synchronously, then reconcile with saved settings. */
export function initAccentColor(): void {
  let cached: string | null = null;
  try { cached = localStorage.getItem(STORAGE_KEY); } catch { /* storage unavailable */ }
  applyAccentColor(cached);
  void window.electronAPI?.settings?.get?.()
    .then((settings) => { if (settings?.accentColor) applyAccentColor(settings.accentColor); })
    .catch(() => { /* keep the cached accent */ });
}
