import { describe, expect, it } from 'vitest';

import { nativeTrackPosition } from './native-audio-track';

const delivery = [
  { index: 0, language: 'ita', canPlayDirect: false },
  { index: 1, language: 'ita', canPlayDirect: true },
  { index: 2, language: 'eng', canPlayDirect: true },
];
const native = (...languages: string[]) => {
  const list: { length: number; [position: number]: { language?: string } } = {
    length: languages.length,
  };
  languages.forEach((language, position) => (list[position] = { language }));
  return list;
};

describe('nativeTrackPosition', () => {
  it('selects by position when the player lists every track', () => {
    expect(nativeTrackPosition(delivery, 1, native('ita', 'ita', 'eng'))).toBe(1);
    expect(nativeTrackPosition(delivery, 2, native('ita', 'ita', 'eng'))).toBe(2);
  });

  it('skips the tracks a player leaves out because it cannot decode them', () => {
    // AVPlay on a TU8072 lists no DTS track: Italian AAC is its first
    expect(nativeTrackPosition(delivery, 1, native('ita', 'eng'))).toBe(0);
    expect(nativeTrackPosition(delivery, 2, native('ita', 'eng'))).toBe(1);
    expect(nativeTrackPosition(delivery, 0, native('ita', 'eng'))).toBe(-1);
  });

  it('matches by language when the counts tell nothing', () => {
    // A player that left out an English track the server thought it decodes
    expect(nativeTrackPosition(delivery, 1, native('ita'))).toBe(0);
    expect(nativeTrackPosition(delivery, 2, native('ita'))).toBe(-1);
  });

  it('takes the index as the position without a delivery', () => {
    expect(nativeTrackPosition(undefined, 1, native('ita', 'eng'))).toBe(1);
    expect(nativeTrackPosition(undefined, 3, native('ita', 'eng'))).toBe(-1);
  });
});
