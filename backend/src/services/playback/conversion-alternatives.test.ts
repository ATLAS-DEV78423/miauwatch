import { Language, Quality, VideoCodec } from '@miauwatch/source-metadata-extractor';

import {
  conversionLast,
  namedForConversion,
  namedStandIn,
  resolutionStep,
  standsIn,
  type VideoSize,
} from './conversion-alternatives';

const check = (
  candidate: Partial<Parameters<typeof standsIn>[0]['candidate']>,
  overrides: Partial<Parameters<typeof standsIn>[0]> = {}
) =>
  standsIn({
    candidate: {
      broadcasters: 12,
      languages: null,
      quality: Quality.FHD,
      videoCodec: VideoCodec.X264,
      ...candidate,
    },
    storage: null,
    probed: false,
    reference: { quality: Quality.FHD, languages: null },
    decodesHevc: false,
    viewerLanguages: ['en'],
    ...overrides,
  });

describe('a source standing in for one that needs converting', () => {
  it('stands in when alive, named as playable, as good and in the viewer language', () => {
    expect(check({})).toBe(true);
  });

  it('needs a live swarm, or a download of its own', () => {
    expect(check({ broadcasters: 0 })).toBe(false);
    expect(check({ broadcasters: undefined })).toBe(false);
    const storage = {
      sourceId: 1,
      verifiedBytes: 1024,
      allocatedBytes: 1024,
      downloaded: 10,
      videoComplete: false,
      localOnly: false,
    };
    expect(check({ broadcasters: 0 }, { storage })).toBe(true);
  });

  it('unprobed, must not be named as needing conversion itself', () => {
    expect(check({ videoCodec: VideoCodec.X264_10BIT })).toBe(false);
    expect(check({ videoCodec: VideoCodec.X265 })).toBe(false);
    expect(check({ videoCodec: VideoCodec.X265 }, { decodesHevc: true })).toBe(true);
    // Once probed, its delivery decides, not its name.
    expect(check({ videoCodec: VideoCodec.X264_10BIT }, { probed: true })).toBe(true);
  });

  it('may be one quality step lower, not two', () => {
    expect(check({ quality: Quality.HD })).toBe(true);
    expect(check({ quality: Quality.SD })).toBe(false);
    expect(check({ quality: null })).toBe(true);
    expect(check({ quality: Quality.SD }, { reference: { quality: null, languages: null } })).toBe(
      true
    );
  });

  it('is compared by probed frame size when both files are probed', () => {
    const sizes = (candidate: VideoSize | null, reference: VideoSize | null) => ({
      sizes: { candidate, reference },
    });
    // Both named 1080p: a 576p upscale is two steps below a 1440×1080 file.
    expect(check({}, sizes({ width: 760, height: 576 }, { width: 1440, height: 1080 }))).toBe(
      false
    );
    expect(check({}, sizes({ width: 1280, height: 720 }, { width: 1440, height: 1080 }))).toBe(
      true
    );
    // A wide frame counts by its width.
    expect(check({}, sizes({ width: 1920, height: 800 }, { width: 1920, height: 1080 }))).toBe(
      true
    );
    // A size unknown on either side leaves the names to decide.
    expect(check({ quality: Quality.SD }, sizes({ width: 1920, height: 1080 }, null))).toBe(false);
    expect(check({}, sizes(null, { width: 1920, height: 1080 }))).toBe(true);
  });

  it('refuses an unprobed candidate whose name gives no quality once the converted size is known', () => {
    const reference = { width: 1440, height: 1080 };
    expect(check({ quality: null }, { sizes: { candidate: null, reference } })).toBe(false);
    expect(check({ quality: Quality.HD }, { sizes: { candidate: null, reference } })).toBe(true);
    // Without the converted file's size, an unnamed quality decides nothing, as before.
    expect(check({ quality: null })).toBe(true);
  });

  it('is ruled out by its name alone before its file is resolved', () => {
    const reference = { quality: Quality.FHD, languages: null };
    expect(namedStandIn({ quality: Quality.SD, languages: null }, reference, ['en'])).toBe(false);
    expect(namedStandIn({ quality: Quality.HD, languages: null }, reference, ['en'])).toBe(true);
    expect(namedStandIn({ quality: null, languages: null }, reference, ['en'])).toBe(true);
    // Named 1080p, probed 704×480: a 480p release is as good.
    const dvd = { width: 704, height: 480 };
    expect(namedStandIn({ quality: Quality.SD, languages: null }, reference, ['en'], dvd)).toBe(
      true
    );
  });

  it('reads frame sizes as quality steps', () => {
    expect(resolutionStep({ width: 3840, height: 2160 })).toBe(3);
    expect(resolutionStep({ width: 1440, height: 1080 })).toBe(2);
    expect(resolutionStep({ width: 1280, height: 720 })).toBe(1);
    expect(resolutionStep({ width: 704, height: 480 })).toBe(0);
    expect(resolutionStep({})).toBeNull();
  });

  it('must be in the viewer language, unless the converted one is not either', () => {
    expect(check({ languages: [Language.FRENCH] })).toBe(false);
    expect(
      check(
        { languages: [Language.FRENCH] },
        { reference: { quality: Quality.FHD, languages: [Language.FRENCH] } }
      )
    ).toBe(true);
  });
});

describe('sources named for conversion', () => {
  it('are 10-bit H.264 always, H.265 only for a client that does not decode it', () => {
    expect(namedForConversion({ videoCodec: VideoCodec.X264_10BIT }, true)).toBe(true);
    expect(namedForConversion({ videoCodec: VideoCodec.X265_10BIT }, false)).toBe(true);
    expect(namedForConversion({ videoCodec: VideoCodec.X265_10BIT }, true)).toBe(false);
    expect(namedForConversion({ videoCodec: null }, false)).toBe(false);
  });

  it('rank after the rest, each group keeping its order', () => {
    const sources = [
      { id: 1, videoCodec: VideoCodec.X264_10BIT },
      { id: 2, videoCodec: VideoCodec.X265 },
      { id: 3, videoCodec: VideoCodec.X264 },
      { id: 4, videoCodec: null },
    ];
    expect(conversionLast(sources, false).map(source => source.id)).toEqual([3, 4, 1, 2]);
    expect(conversionLast(sources, true).map(source => source.id)).toEqual([2, 3, 4, 1]);
  });
});
