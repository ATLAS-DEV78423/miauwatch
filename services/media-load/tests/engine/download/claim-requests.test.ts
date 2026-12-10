import { ClaimRequests } from '../../../src/engine/download/claim-requests';
import type { GreedyDownload } from '../../../src/engine/download/types';

describe('ClaimRequests.predownload', () => {
  const target = { source: { id: 7 }, filePath: 'Show.S01E02.mkv' } as never;
  const claim = { kind: 'prefetch', ownerKey: 'next:viewer:e:1:1:2' } as const;
  const requests = (download: Partial<GreedyDownload>) =>
    new ClaimRequests(
      {} as never,
      jest.fn(async () => ({ sourceId: 7, torrent: null, ...download }) as GreedyDownload),
      {} as never,
      {} as never,
      {} as never
    );

  it('answers true for a stored file, which needs no torrent', async () => {
    await expect(requests({}).predownload(target, claim)).resolves.toBe(true);
  });

  it('answers false for a file claimed while fenced with nothing to download it', async () => {
    await expect(requests({ fenced: true }).predownload(target, claim)).resolves.toBe(false);
  });
});
