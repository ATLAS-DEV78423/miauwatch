import type { StorageRemovalResult } from '@miauwatch/service-contracts';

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
    expect(removeStorageWithResult).toHaveBeenCalledWith(7);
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
    expect(getMediaFiles).toHaveBeenCalledWith(expect.objectContaining({ source: { id: 7 } }));
  });

  it('does not treat a single video file as a season pack', async () => {
    const { service } = setup();

    await expect(service.hasSiblingVideoFiles(7)).resolves.toBe(false);
  });
});
