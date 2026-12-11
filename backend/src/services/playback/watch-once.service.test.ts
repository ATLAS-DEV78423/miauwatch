jest.mock('@logger');

import type { StorageRemovalResult } from '@miauwatch/service-contracts';

import type { ContentSource } from '@entities/content-source.entity';
import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';

import type { AudioPlaybackService, ProbeResult } from './audio-playback.service';
import { ClamAvUnavailableError, type ClamAvVerdict } from './clamav.service';
import type { PlaybackTarget } from './playback-target';
import {
  MAX_CLAMAV_SCAN_BYTES,
  WatchOnceRejectedError,
  WatchOnceService,
  type WatchOnceServiceOptions,
  WatchOnceSizeRejectedError,
  WatchOnceTimeoutError,
} from './watch-once.service';

const target = {
  source: { id: 7 },
  filePath: 'movie.mkv',
  matchKind: 'movie',
} as unknown as PlaybackTarget;

/** Fakes advance a virtual clock inside `sleep`, so no test waits on a real timer. */
const setup = (overrides: Partial<WatchOnceServiceOptions> = {}) => {
  let time = 0;
  const isFileComplete = jest.fn(async () => true);
  const predownload = jest.fn(async () => true);
  const getMediaFiles = jest.fn(async () => ({
    storeName: 's',
    filenameSalt: 'k',
    pieceLength: 1,
    files: [{ path: 'movie.mkv', length: 100, offset: 0 }],
  }));
  const removeStorageWithResult = jest.fn(
    async (): Promise<StorageRemovalResult> => ({ status: 'removed', bytes: 42 })
  );
  const releaseClaims = jest.fn(async () => undefined);
  const probeFresh = jest.fn(
    async (): Promise<ProbeResult> => ({ streams: [{ codec_type: 'video' }] })
  );
  const probeFile = jest.fn(async (): Promise<ProbeResult> => ({ streams: [] }));
  const scan = jest.fn(async (): Promise<ClamAvVerdict> => 'ok');
  const sleep = jest.fn(async (ms: number) => {
    time += ms;
  });
  const now = jest.fn(() => time);
  const service = new WatchOnceService({
    mediaLoad: {
      isFileComplete,
      predownload,
      getMediaFiles,
      removeStorageWithResult,
      releaseClaims,
    } as unknown as MediaLoadClientService,
    audio: { probeFresh, probeFile } as unknown as AudioPlaybackService,
    sources: {
      findById: jest.fn(async (id: number) => ({ id, hash: 'abc' }) as unknown as ContentSource),
    },
    clamAv: { scan },
    sleep,
    now,
    timeoutMs: 3_000,
    intervalMs: 1_000,
    maxReleaseRetries: 2,
    ...overrides,
  });
  return {
    service,
    isFileComplete,
    predownload,
    getMediaFiles,
    removeStorageWithResult,
    releaseClaims,
    probeFresh,
    probeFile,
    scan,
    sleep,
    now,
  };
};

describe('WatchOnceService claim window', () => {
  it('tracks a source from claim until the grant exists', async () => {
    const { service } = setup();

    expect(service.hasInFlight(7)).toBe(false);
    await service.claim(target, 'owner-1');
    expect(service.hasInFlight(7)).toBe(true);
    service.claimSettled(target, 'owner-1');
    expect(service.hasInFlight(7)).toBe(false);
  });

  it('stays in flight after a failed claim write until the caller releases it', async () => {
    const { service, predownload } = setup();
    predownload.mockRejectedValueOnce(new Error('media-load down'));

    await expect(service.claim(target, 'owner-1')).rejects.toThrow('media-load down');
    // The write may have landed before the error: the source stays held until released.
    expect(service.hasInFlight(7)).toBe(true);
    await service.releaseClaim(target, 'owner-1');
    expect(service.hasInFlight(7)).toBe(false);
  });

  it('drops the in-flight flag when a claim is released', async () => {
    const { service } = setup();

    await service.claim(target, 'owner-1');
    await service.releaseClaim(target, 'owner-1');

    expect(service.hasInFlight(7)).toBe(false);
  });

  it('keeps the flag while another viewer is still verifying the same source', async () => {
    const { service } = setup();

    await service.claim(target, 'owner-1');
    await service.claim(target, 'owner-2');
    service.claimSettled(target, 'owner-1');

    expect(service.hasInFlight(7)).toBe(true);
  });
});

describe('WatchOnceService avScanActive', () => {
  it('is on when a scanner is configured and oversize files are not admitted', async () => {
    const { service } = setup();

    expect(service.avScanActive).toBe(true);
  });

  it('is off without a scanner', async () => {
    const { service } = setup({ clamAv: undefined });

    expect(service.avScanActive).toBe(false);
  });

  it('is off in probe-only mode', async () => {
    const { service } = setup({ probeOnly: true });

    expect(service.avScanActive).toBe(false);
  });

  it('is off when oversized files may play unscanned', async () => {
    const { service } = setup({ skipOversize: true });

    expect(service.avScanActive).toBe(false);
  });
});

describe('WatchOnceService size policy', () => {
  const oversize = {
    storeName: 's',
    filenameSalt: 'k',
    pieceLength: 1,
    files: [{ path: 'movie.mkv', length: MAX_CLAMAV_SCAN_BYTES + 1, offset: 0 }],
  };

  it('rejects an oversized file before it is claimed or downloaded', async () => {
    const { service, getMediaFiles, predownload } = setup();
    getMediaFiles.mockResolvedValueOnce(oversize);

    await expect(service.checkSize(target)).rejects.toBeInstanceOf(WatchOnceSizeRejectedError);
    expect(getMediaFiles).toHaveBeenCalledWith(target);
    expect(predownload).not.toHaveBeenCalled();
  });

  it('skips the size check when oversized files may play unscanned', async () => {
    const { service, getMediaFiles } = setup({ skipOversize: true });

    await expect(service.checkSize(target)).resolves.toBeUndefined();
    expect(getMediaFiles).not.toHaveBeenCalled();
  });

  it('skips an oversize scan after the complete-file probe', async () => {
    const { service, getMediaFiles, probeFresh, scan } = setup({ skipOversize: true });
    getMediaFiles.mockResolvedValueOnce(oversize);

    await expect(service.verify(target)).resolves.toBeUndefined();
    expect(probeFresh).toHaveBeenCalledWith(target);
    expect(scan).not.toHaveBeenCalled();
  });

  it('never scans in probe-only mode', async () => {
    const { service, probeFresh, scan } = setup({ probeOnly: true });

    await expect(service.verify(target)).resolves.toBeUndefined();
    expect(probeFresh).toHaveBeenCalledWith(target);
    expect(scan).not.toHaveBeenCalled();
  });

  it('uses extension and ffprobe alone when no scanner is configured', async () => {
    const { service, getMediaFiles, probeFresh, scan } = setup({ clamAv: undefined });

    await expect(service.verify(target)).resolves.toBeUndefined();
    expect(getMediaFiles).not.toHaveBeenCalled();
    expect(probeFresh).toHaveBeenCalledWith(target);
    expect(scan).not.toHaveBeenCalled();
  });
});

describe('WatchOnceService.verify', () => {
  it('rejects an executable target without polling, probing or scanning it', async () => {
    const { service, isFileComplete, probeFresh, scan, sleep } = setup();

    await expect(service.verify({ ...target, filePath: 'movie.exe' })).rejects.toBeInstanceOf(
      WatchOnceRejectedError
    );
    expect(isFileComplete).not.toHaveBeenCalled();
    expect(probeFresh).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it('rejects a file above the scanner size ceiling as a rejection, not an outage', async () => {
    const { service, getMediaFiles, isFileComplete, probeFresh, scan } = setup();
    getMediaFiles.mockResolvedValueOnce({
      storeName: 's',
      filenameSalt: 'k',
      pieceLength: 1,
      files: [{ path: 'movie.mkv', length: MAX_CLAMAV_SCAN_BYTES + 1, offset: 0 }],
    });

    await expect(service.verify(target)).rejects.toBeInstanceOf(WatchOnceRejectedError);
    expect(getMediaFiles).toHaveBeenCalledWith(target);
    expect(isFileComplete).not.toHaveBeenCalled();
    expect(probeFresh).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
  });

  it('accepts a file exactly at the scanner size ceiling', async () => {
    const { service, getMediaFiles, scan } = setup();
    getMediaFiles.mockResolvedValueOnce({
      storeName: 's',
      filenameSalt: 'k',
      pieceLength: 1,
      files: [{ path: 'movie.mkv', length: MAX_CLAMAV_SCAN_BYTES, offset: 0 }],
    });

    await expect(service.verify(target)).resolves.toBeUndefined();
    expect(scan).toHaveBeenCalledWith(target);
  });

  it('rejects when the file stays incomplete past the timeout', async () => {
    const { service, isFileComplete, probeFresh, sleep } = setup();
    isFileComplete.mockResolvedValue(false);

    await expect(service.verify(target)).rejects.toBeInstanceOf(WatchOnceRejectedError);
    expect(isFileComplete).toHaveBeenCalledWith(7, 'movie.mkv');
    expect(isFileComplete).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledWith(1_000);
    expect(probeFresh).not.toHaveBeenCalled();
  });

  it('signals a download timeout distinctly, so the caller skips rather than deletes', async () => {
    const { service, isFileComplete } = setup();
    isFileComplete.mockResolvedValue(false);

    await expect(service.verify(target)).rejects.toBeInstanceOf(WatchOnceTimeoutError);
  });

  it('resolves once the file is complete and the probe finds real video', async () => {
    const { service, isFileComplete, probeFresh, sleep } = setup();

    await expect(service.verify(target)).resolves.toBeUndefined();
    expect(isFileComplete).toHaveBeenCalledWith(7, 'movie.mkv');
    expect(probeFresh).toHaveBeenCalledWith(target);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('gates on a fresh probe, ignoring a cached probe that finds no video', async () => {
    const { service, probeFresh, probeFile } = setup();
    probeFile.mockResolvedValue({ streams: [{ codec_type: 'audio' }] });

    await expect(service.verify(target)).resolves.toBeUndefined();

    expect(probeFresh).toHaveBeenCalledWith(target);
    expect(probeFile).not.toHaveBeenCalled();
  });

  it('rejects when the probe finds no video stream, without scanning it', async () => {
    const { service, probeFresh, scan } = setup();
    probeFresh.mockResolvedValue({ streams: [{ codec_type: 'audio' }] });

    await expect(service.verify(target)).rejects.toBeInstanceOf(WatchOnceRejectedError);
    probeFresh.mockResolvedValue({});
    await expect(service.verify(target)).rejects.toBeInstanceOf(WatchOnceRejectedError);
    expect(scan).not.toHaveBeenCalled();
  });

  it('rejects a file the scanner reports as infected', async () => {
    const { service, probeFresh, scan } = setup();
    scan.mockResolvedValue('found');

    await expect(service.verify(target)).rejects.toBeInstanceOf(WatchOnceRejectedError);
    expect(probeFresh).toHaveBeenCalledWith(target);
    expect(scan).toHaveBeenCalledWith(target);
  });

  it('resolves when the scanner reports the file clean', async () => {
    const { service, scan } = setup();

    await expect(service.verify(target)).resolves.toBeUndefined();
    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledWith(target);
  });

  it('propagates a scanner outage unchanged', async () => {
    const { service, scan } = setup();
    const failure = new ClamAvUnavailableError('ClamAV scan timed out');
    scan.mockRejectedValue(failure);

    await expect(service.verify(target)).rejects.toBe(failure);
  });
});

describe('WatchOnceService.release', () => {
  it('retries while playback is active and resolves once the storage is removed', async () => {
    const { service, removeStorageWithResult, sleep } = setup();
    removeStorageWithResult
      .mockResolvedValueOnce({ status: 'active_playback' })
      .mockResolvedValueOnce({ status: 'active_playback' })
      .mockResolvedValueOnce({ status: 'removed', bytes: 42 });

    await expect(service.release(7)).resolves.toEqual({ status: 'removed', bytes: 42 });
    expect(removeStorageWithResult).toHaveBeenCalledTimes(3);
    expect(removeStorageWithResult).toHaveBeenCalledWith(7, {});
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(1_000);
  });

  it('gives up after the bounded retries and returns the last result', async () => {
    const { service, removeStorageWithResult, sleep } = setup();
    removeStorageWithResult.mockResolvedValue({ status: 'active_playback' });

    await expect(service.release(7)).resolves.toEqual({ status: 'active_playback' });
    expect(removeStorageWithResult).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('decides before each attempt and names the decision time to media-load', async () => {
    const { service, removeStorageWithResult, sleep } = setup();
    removeStorageWithResult
      .mockResolvedValueOnce({ status: 'active_playback' })
      .mockResolvedValueOnce({ status: 'removed', bytes: 42 });
    const decide = jest.fn(async () => true);

    await expect(service.release(7, decide)).resolves.toEqual({ status: 'removed', bytes: 42 });

    expect(decide).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    // The virtual clock moved by the sleep: the second attempt names its own decision time.
    expect(removeStorageWithResult.mock.calls).toEqual([
      [7, { unclaimedSince: new Date(0).toISOString() }],
      [7, { unclaimedSince: new Date(1_000).toISOString() }],
    ]);
  });

  it('holds without removing when the decision keeps the source', async () => {
    const { service, removeStorageWithResult } = setup();

    await expect(service.release(7, async () => false)).resolves.toEqual({ status: 'held' });
    expect(removeStorageWithResult).not.toHaveBeenCalled();
  });

  it('holds while an admission is claiming the source, before its claim is written', async () => {
    const { service, predownload, removeStorageWithResult } = setup();
    let written!: () => void;
    predownload.mockImplementationOnce(
      () => new Promise<boolean>(resolve => (written = () => resolve(true)))
    );
    const claiming = service.claim(target, 'owner-1');

    await expect(service.release(7, async () => true)).resolves.toEqual({ status: 'held' });
    expect(removeStorageWithResult).not.toHaveBeenCalled();
    written();
    await claiming;
  });

  it('holds when an admission begins claiming the source while the decision reads', async () => {
    const { service, removeStorageWithResult } = setup();

    const outcome = await service.release(7, async () => {
      void service.claim(target, 'owner-1');
      return true;
    });
    expect(outcome).toEqual({ status: 'held' });
    expect(removeStorageWithResult).not.toHaveBeenCalled();
  });

  it('does not retry a removal media-load refused for a newer claim', async () => {
    const { service, removeStorageWithResult, sleep } = setup();
    removeStorageWithResult.mockResolvedValue({ status: 'claimed' });

    await expect(service.release(7, async () => true)).resolves.toEqual({ status: 'claimed' });
    expect(removeStorageWithResult).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('returns other removal outcomes immediately', async () => {
    const { service, removeStorageWithResult, sleep } = setup();
    removeStorageWithResult.mockResolvedValue({ status: 'cleanup_failed' });

    await expect(service.release(7)).resolves.toEqual({ status: 'cleanup_failed' });
    expect(removeStorageWithResult).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('WatchOnceService file claims', () => {
  it('claims the whole file with a non-expiring watched claim before waiting', async () => {
    const { service, predownload } = setup();

    await service.claim(target, 'owner-1');

    expect(predownload).toHaveBeenCalledWith(target, {
      kind: 'watched',
      ownerKey: 'owner-1',
      ttlMs: null,
    });
  });

  it('releases only the watched claim when a scan cannot complete', async () => {
    const { service, releaseClaims } = setup();

    await service.releaseClaim(target, 'owner-1');

    expect(releaseClaims).toHaveBeenCalledWith(7, 'owner-1', 'watched');
  });

  it("keeps the shared claim while another of the owner's admissions or sessions uses it", async () => {
    const { service, releaseClaims } = setup();
    await service.claim(target, 'owner-1');
    await service.claim(target, 'owner-1');

    // The other tab is still verifying: only this admission settles.
    await service.releaseClaim(target, 'owner-1');
    expect(releaseClaims).not.toHaveBeenCalled();
    expect(service.hasInFlight(7)).toBe(true);

    // The last admission ends, but a session of the owner plays the source.
    await service.releaseClaim(target, 'owner-1', () => true);
    expect(releaseClaims).not.toHaveBeenCalled();
    expect(service.hasInFlight(7)).toBe(false);
  });

  it('settles an admission whose release fails, and retries the release in the sweep', async () => {
    const { service, releaseClaims } = setup();
    await service.claim(target, 'owner-1');
    releaseClaims.mockRejectedValueOnce(new Error('media-load unreachable'));

    await expect(service.releaseClaim(target, 'owner-1')).resolves.toBeUndefined();
    expect(service.hasInFlight(7)).toBe(false);

    await service.retryReleases();
    expect(releaseClaims).toHaveBeenCalledTimes(2);
    await service.retryReleases();
    expect(releaseClaims).toHaveBeenCalledTimes(2);
  });

  it('drops a failed release once the owner claims the source again', async () => {
    const { service, releaseClaims } = setup();
    await service.claim(target, 'owner-1');
    releaseClaims.mockRejectedValueOnce(new Error('media-load unreachable'));
    await service.releaseClaim(target, 'owner-1');

    await service.claim(target, 'owner-1');
    service.claimSettled(target, 'owner-1');
    await service.retryReleases();

    // The new claim holds a granted session: the old failure must not release it.
    expect(releaseClaims).toHaveBeenCalledTimes(1);
  });

  it('skips a failed release the owner cancelled while the sweep retried another', async () => {
    const { service, releaseClaims } = setup();
    const other = { ...target, source: { ...target.source, id: 8 } } as typeof target;
    releaseClaims.mockRejectedValueOnce(new Error('down')).mockRejectedValueOnce(new Error('down'));
    await service.claim(target, 'owner-1');
    await service.releaseClaim(target, 'owner-1');
    await service.claim(other, 'owner-2');
    await service.releaseClaim(other, 'owner-2');

    let answer!: () => void;
    releaseClaims.mockImplementationOnce(
      () => new Promise<undefined>(resolve => (answer = () => resolve(undefined)))
    );
    const sweep = service.retryReleases();
    // While source 7's retry waits, owner-2 claims source 8 again and gets a grant.
    await service.claim(other, 'owner-2');
    service.claimSettled(other, 'owner-2');
    answer();
    await sweep;

    expect((releaseClaims.mock.calls as unknown as Array<[number]>).map(call => call[0])).toEqual([
      7, 8, 7,
    ]);
  });

  it('writes a new claim only after a release on its way for the same owner', async () => {
    const { service, releaseClaims, predownload } = setup();
    await service.claim(target, 'owner-1');
    let answer!: () => void;
    releaseClaims.mockImplementationOnce(
      () => new Promise<undefined>(resolve => (answer = () => resolve(undefined)))
    );
    const releasing = service.releaseClaim(target, 'owner-1');

    const claiming = service.claim(target, 'owner-1');
    await Promise.resolve();
    expect(predownload).toHaveBeenCalledTimes(1);
    answer();
    await Promise.all([releasing, claiming]);
    expect(predownload).toHaveBeenCalledTimes(2);
  });

  it('counts a claim in flight before it is written, so a failed claim settles only itself', async () => {
    const { service, predownload, releaseClaims } = setup();
    await service.claim(target, 'owner-1');
    predownload.mockRejectedValueOnce(new Error('media-load unreachable'));
    await expect(service.claim(target, 'owner-1')).rejects.toThrow('media-load unreachable');

    await service.releaseClaim(target, 'owner-1');
    expect(service.hasInFlight(7)).toBe(true);
    expect(releaseClaims).not.toHaveBeenCalled();
  });

  it('detects a season pack with sibling video files', async () => {
    const { service, getMediaFiles } = setup();
    getMediaFiles.mockResolvedValueOnce({
      storeName: 's',
      filenameSalt: 'k',
      pieceLength: 1,
      files: [
        { path: 'S01E01.mkv', length: 100, offset: 0 },
        { path: 'S01E02.mkv', length: 100, offset: 100 },
        { path: 'sample.txt', length: 2, offset: 200 },
      ],
    });

    await expect(service.hasSiblingVideoFiles(7)).resolves.toBe(true);
    // The stored source, with its hash: an id alone would replace media-load's description.
    expect(getMediaFiles).toHaveBeenCalledWith(
      expect.objectContaining({ source: { id: 7, hash: 'abc' } })
    );
  });

  it('keeps a source that is no longer stored', async () => {
    const { service, getMediaFiles } = setup({ sources: { findById: jest.fn(async () => null) } });

    await expect(service.hasSiblingVideoFiles(7)).resolves.toBe(true);
    expect(getMediaFiles).not.toHaveBeenCalled();
  });

  it("keeps a source in flight until each of an owner's claims settles", async () => {
    const { service } = setup();
    await service.claim(target, 'owner-1');
    await service.claim(target, 'owner-1');

    service.claimSettled(target, 'owner-1');
    expect(service.hasInFlight(7)).toBe(true);
    service.claimSettled(target, 'owner-1');
    expect(service.hasInFlight(7)).toBe(false);
  });

  it('does not treat a single video file as a season pack', async () => {
    const { service } = setup();

    await expect(service.hasSiblingVideoFiles(7)).resolves.toBe(false);
  });
});
