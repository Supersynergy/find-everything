// Color theme. Same presets and rules as AppTheme.swift: any picked color stays readable,
// because filled surfaces and text colors are derived from it instead of used raw.
export interface ThemeSettings { themeAccent: string; themeAccent2: string; themeTint: number; themeRadius: number; gradientOutlines: boolean }
export const PRESETS: [string, string, string, boolean][] = [
  ['Aurora', '#5b57d9', '#12b5cb', true], ['Ocean', '#1668c7', '#14b8a6', true], ['Sunset', '#c2410c', '#db2777', true],
  ['Forest', '#047857', '#84cc16', true], ['Graphite', '#475569', '#94a3b8', true], ['Classic', '#1758b8', '#1758b8', false],
];
// Quiet default: one muted accent, solid outlines. The six presets above are the 0.3.61 themes ("Earlier themes").
export const DEFAULT_THEME: ThemeSettings = { themeAccent: '#345e50', themeAccent2: '#788e7e', themeTint: 0, themeRadius: 9, gradientOutlines: false };
export const FINISHES: [string, string, string][] = [
  ['Sage', '#345e50', '#788e7e'], ['Carbon', '#454847', '#838684'], ['Walnut', '#70523f', '#a78871'],
  ['Olive', '#596039', '#90936e'], ['Merlot', '#783e4b', '#af818b'], ['Bronze', '#805e27', '#b59969'],
];
export const finishTheme = (accent: string, accent2: string): ThemeSettings => ({ ...DEFAULT_THEME, themeAccent: accent, themeAccent2: accent2 });
export const earlierTheme = (accent: string, accent2: string, gradient: boolean): ThemeSettings =>
  ({ themeAccent: accent, themeAccent2: accent2, themeTint: 4, themeRadius: 8, gradientOutlines: gradient });
/** Settings saved by 0.3.61 or older that still hold the old default get the new one; any other choice stays. */
export const isLegacyDefault = (t: Partial<ThemeSettings>) => t.themeAccent === '#5b57d9' && t.themeAccent2 === '#12b5cb' && t.themeTint === 4 && t.themeRadius === 8 && t.gradientOutlines === true;

export const isHex = (v: unknown): v is string => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
const rgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const luminance = (hex: string) => {
  const [r, g, b] = rgb(hex).map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export const contrast = (a: string, b: string) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
const mix = (a: string, b: string, t: number) => '#' + rgb(a).map((v, i) => Math.round(v + (rgb(b)[i] - v) * t).toString(16).padStart(2, '0')).join('');

/** The nearest shade of `color` with a 4.5:1 contrast against `against`, moving toward black or white. */
export function readable(color: string, against: string) {
  const toward = luminance(against) > 0.2 ? '#000000' : '#ffffff';
  for (let t = 0; t < 1; t += 0.04) { const shade = mix(color, toward, t); if (contrast(shade, against) >= 4.5) return shade; }
  return toward;
}

const same = (x: ThemeSettings, y: ThemeSettings) => x.themeAccent.toLowerCase() === y.themeAccent && x.themeAccent2.toLowerCase() === y.themeAccent2
  && x.themeTint === y.themeTint && x.themeRadius === y.themeRadius && x.gradientOutlines === y.gradientOutlines;
export function presetName(t: ThemeSettings) {
  return FINISHES.find(([, a, b]) => same(t, finishTheme(a, b)))?.[0] ?? PRESETS.find(([, a, b, g]) => same(t, earlierTheme(a, b, g)))?.[0] ?? 'Custom';
}

export function themeVariables(t: ThemeSettings): Record<string, string> {
  const accent = isHex(t.themeAccent) ? t.themeAccent : DEFAULT_THEME.themeAccent;
  const accent2 = isHex(t.themeAccent2) ? t.themeAccent2 : DEFAULT_THEME.themeAccent2;
  const clamp = (v: number, lo: number, hi: number, fallback: number) => Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
  const fill = readable(accent, '#ffffff');
  return {
    '--glow': accent, '--accent2': accent2,
    '--accent': fill, '--accent-end': t.gradientOutlines ? readable(accent2, '#ffffff') : fill,
    '--accent-on-light': readable(accent, '#f5f6f4'), '--accent-on-dark': readable(accent, '#262927'),
    '--tint': clamp(t.themeTint, 0, 16, DEFAULT_THEME.themeTint) + '%',
    '--radius': clamp(t.themeRadius, 0, 14, DEFAULT_THEME.themeRadius) + 'px',
  };
}

export function applyTheme(t: ThemeSettings, root: HTMLElement = document.documentElement) {
  for (const [name, value] of Object.entries(themeVariables(t))) root.style.setProperty(name, value);
  root.dataset.outline = t.gradientOutlines ? 'gradient' : 'solid';
}
