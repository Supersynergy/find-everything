import {expect, test} from 'bun:test';
import {contrast, DEFAULT_THEME, PRESETS, presetName, readable, themeVariables} from '../ui/theme';

const steps = ['00', '33', '66', '99', 'cc', 'ff'];
const colors = steps.flatMap(r => steps.flatMap(g => steps.map(b => `#${r}${g}${b}`)));

test('any picked color yields readable fills and text', () => {
  for (const color of colors) {
    for (const against of ['#ffffff', '#f1f5f9', '#1c2736']) expect(contrast(readable(color, against), against)).toBeGreaterThanOrEqual(4.5);
    const v = themeVariables({...DEFAULT_THEME, themeAccent: color, themeAccent2: color});
    expect(contrast(v['--accent'], '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v['--accent-end'], '#ffffff')).toBeGreaterThanOrEqual(4.5);
  }
});

test('presets are recognised and edited colors are Custom', () => {
  for (const [name, themeAccent, themeAccent2, gradientOutlines] of PRESETS) expect(presetName({...DEFAULT_THEME, themeAccent, themeAccent2, gradientOutlines})).toBe(name);
  expect(presetName(DEFAULT_THEME)).toBe('Aurora');
  expect(presetName({...DEFAULT_THEME, themeAccent: '#000001'})).toBe('Custom');
});

test('a damaged settings file cannot break the styles', () => {
  const v = themeVariables({themeAccent: 'red;}', themeAccent2: undefined as never, themeTint: 999, themeRadius: Number.NaN, gradientOutlines: true});
  expect(v['--glow']).toBe(DEFAULT_THEME.themeAccent);
  expect(v['--accent2']).toBe(DEFAULT_THEME.themeAccent2);
  expect(v['--tint']).toBe('16%');
  expect(v['--radius']).toBe('8px');
});
