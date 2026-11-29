import { describe, expect, it } from 'bun:test';

import { buildMagnet, magnetHash } from '../src/normalize/magnet';

describe('buildMagnet', () => {
  const hash = '3afd1183addf7b76e2026579cb9ee9014c2789ab';

  it('keeps the xt literal so webtorrent can parse it', () => {
    const magnet = buildMagnet(hash, 'Gintama (01-126)', 'magnet:?tr=udp%3A%2F%2Fextra%3A80');
    expect(magnet.startsWith(`magnet:?xt=urn:btih:${hash}&dn=Gintama+%2801-126%29&tr=`)).toBe(true);
    expect(new URL(magnet).searchParams.getAll('tr')).toContain('udp://extra:80');
    expect(magnetHash(magnet)).toBe(hash);
  });

  it('uses btmh for v2 hashes', () => {
    const v2 = 'a'.repeat(64);
    expect(buildMagnet(v2, 'x')).toStartWith(`magnet:?xt=urn:btmh:1220${v2}&dn=x`);
  });
});
