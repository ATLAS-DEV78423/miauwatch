import { describe, expect, it } from 'bun:test';
import parseTorrent from 'parse-torrent';

import {
  clearPiecesInBitfield,
  normalizeMagnetLink,
  pieceRangeOf,
} from '../../src/engine/download.utils';

describe('piece range helpers', () => {
  it('maps a byte range to the inclusive pieces it overlaps', () => {
    expect(pieceRangeOf(4, 0, 6)).toEqual({ first: 0, last: 1 });
    expect(pieceRangeOf(4, 6, 14)).toEqual({ first: 1, last: 4 });
    expect(pieceRangeOf(4, 8, 4)).toEqual({ first: 2, last: 2 });
    expect(pieceRangeOf(4, 8, 0)).toBeNull();
  });

  it('clears whole piece ranges in a copy of the bitfield', () => {
    const bitfield = Uint8Array.of(0b11111111, 0b11110000);
    const cleared = clearPiecesInBitfield(bitfield, [
      { first: 1, last: 2 },
      { first: 9, last: 9 },
    ]);
    expect([...cleared]).toEqual([0b10011111, 0b10110000]);
    expect([...bitfield]).toEqual([0b11111111, 0b11110000]);
  });
});

describe('normalizeMagnetLink', () => {
  const hash = '3afd1183addf7b76e2026579cb9ee9014c2789ab';

  it('decodes a percent-encoded xt so webtorrent can parse it', async () => {
    const link = normalizeMagnetLink(
      `magnet:?xt=urn%3Abtih%3A${hash}&dn=Gintama+%2801-126%29&tr=udp%3A%2F%2Ft.example%3A1337`
    );
    expect(link).toBe(
      `magnet:?xt=urn:btih:${hash}&dn=Gintama+%2801-126%29&tr=udp%3A%2F%2Ft.example%3A1337`
    );
    expect((await parseTorrent(link)).infoHash).toBe(hash);
  });

  it('leaves literal magnets, hashes and malformed values alone', () => {
    const literal = `magnet:?xt=urn:btih:${hash}&dn=x`;
    expect(normalizeMagnetLink(literal)).toBe(literal);
    expect(normalizeMagnetLink(hash)).toBe(hash);
    expect(normalizeMagnetLink('magnet:?xt=%E0%A4%A')).toBe('magnet:?xt=%E0%A4%A');
  });
});
