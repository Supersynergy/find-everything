import {expect, test} from 'bun:test';
import {contrast, DEFAULT_THEME, earlierTheme, FINISHES, finishTheme, isLegacyDefault, PRESETS, presetName, readable, themeVariables} from '../ui/theme';

const steps = ['00', '33', '66', '99', 'cc', 'ff'];
const colors = steps.flatMap(r => steps.flatMap(g => steps.map(b => `#${r}${g}${b}`)));

test('any picked color yields readable fills and text', () => {
  for (const color of colors) {
    for (const against of ['#ffffff', '#f5f6f4', '#262927']) expect(contrast(readable(color, against), against)).toBeGreaterThanOrEqual(4.5);
    const v = themeVariables({...DEFAULT_THEME, themeAccent: color, themeAccent2: color});
    expect(contrast(v['--accent'], '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v['--accent-end'], '#ffffff')).toBeGreaterThanOrEqual(4.5);
  }
});

test('finishes and earlier presets are recognised and edited colors are Custom', () => {
  for (const [name, a, b] of FINISHES) expect(presetName(finishTheme(a, b))).toBe(name);
  for (const [name, a, b, gradient] of PRESETS) expect(presetName(earlierTheme(a, b, gradient))).toBe(name);
  expect(presetName(DEFAULT_THEME)).toBe('Sage');
  expect(presetName({...DEFAULT_THEME, themeRadius: 11})).toBe('Custom');
  expect(presetName({...DEFAULT_THEME, themeAccent: '#000001'})).toBe('Custom');
});

test('every finish is readable in light and dark and quiet (no blue-violet hues)', () => {
  for (const [, a, b] of FINISHES) {
    const v = themeVariables(finishTheme(a, b));
    expect(contrast(v['--accent'], '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v['--accent-on-light'], '#f5f6f4')).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v['--accent-on-dark'], '#262927')).toBeGreaterThanOrEqual(4.5);
    const [r, g, bl] = [1, 3, 5].map(i => parseInt(a.slice(i, i + 2), 16));
    expect(bl).toBeLessThanOrEqual(Math.max(r, g));
  }
});

test('only the exact 0.3.61 default is migrated', () => {
  expect(isLegacyDefault({themeAccent: '#5b57d9', themeAccent2: '#12b5cb', themeTint: 4, themeRadius: 8, gradientOutlines: true})).toBe(true);
  expect(isLegacyDefault({themeAccent: '#5b57d9', themeAccent2: '#12b5cb', themeTint: 4, themeRadius: 8, gradientOutlines: false})).toBe(false);
  expect(isLegacyDefault({themeAccent: '#805342'})).toBe(false);
  expect(isLegacyDefault({})).toBe(false);
});

test('a damaged settings file cannot break the styles', () => {
  const v = themeVariables({themeAccent: 'red;}', themeAccent2: undefined as never, themeTint: 999, themeRadius: Number.NaN, gradientOutlines: true});
  expect(v['--glow']).toBe(DEFAULT_THEME.themeAccent);
  expect(v['--accent2']).toBe(DEFAULT_THEME.themeAccent2);
  expect(v['--tint']).toBe('16%');
  expect(v['--radius']).toBe(DEFAULT_THEME.themeRadius + 'px');
});
