// React Native colours ('#rgb', '#rgba', '#rrggbb', '#rrggbbaa', 'rgb()', 'rgba()', and the named
// colours below) → '#rrggbbaa', the one form the native side reads.

const NAMED: Record<string, string> = {
  transparent: '#00000000',
  black: '#000000ff',
  white: '#ffffffff',
  red: '#ff0000ff',
  green: '#008000ff',
  blue: '#0000ffff',
  gray: '#808080ff',
  grey: '#808080ff',
  yellow: '#ffff00ff',
  orange: '#ffa500ff',
};

const hex2 = (n: number) => {
  const clamped = Math.max(0, Math.min(255, Math.round(n)));
  return (clamped < 16 ? '0' : '') + clamped.toString(16);
};

const cache = new Map<string, string | null>();

/** '#rrggbbaa', or null for a colour React Native wouldn't take. */
export function normalizeColor(color: string): string | null {
  const cached = cache.get(color);
  if (cached !== undefined) return cached;
  const result = parse(color.trim().toLowerCase());
  cache.set(color, result);
  return result;
}

function parse(color: string): string | null {
  const named = NAMED[color];
  if (named) return named;
  if (color.charAt(0) === '#') {
    const hex = color.slice(1);
    if (!/^[0-9a-f]+$/.test(hex)) return null;
    if (hex.length === 3 || hex.length === 4) {
      const full = hex
        .split('')
        .map(c => c + c)
        .join('');
      return '#' + (hex.length === 3 ? full + 'ff' : full);
    }
    if (hex.length === 6) return '#' + hex + 'ff';
    if (hex.length === 8) return '#' + hex;
    return null;
  }
  const match = /^rgba?\(([^)]*)\)$/.exec(color);
  if (!match || !match[1]) return null;
  const parts = match[1].split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const channel = (part: string) =>
    part.endsWith('%') ? (parseFloat(part) * 255) / 100 : parseFloat(part);
  const alphaPart = parts[3];
  const alpha =
    alphaPart === undefined
      ? 1
      : alphaPart.endsWith('%')
        ? parseFloat(alphaPart) / 100
        : parseFloat(alphaPart);
  const values = [channel(parts[0]!), channel(parts[1]!), channel(parts[2]!), alpha * 255];
  if (values.some(v => Number.isNaN(v))) return null;
  return '#' + values.map(hex2).join('');
}

/** 'r g b a' with a in 0–1, the form the gradient rasterizer reads. */
export function colorToRgba(color: string): string {
  const hex = normalizeColor(color) ?? '#00000000';
  const n = (i: number) => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
  return `${n(0)} ${n(1)} ${n(2)} ${Math.round((n(3) / 255) * 1000) / 1000}`;
}
