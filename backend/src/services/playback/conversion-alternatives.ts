import type { StorageState } from '@miauwatch/service-contracts';
import { VideoCodec } from '@miauwatch/source-metadata-extractor';

import { type ContentSource, QUALITIES } from '@entities/content-source.entity';
import { madeForOtherLanguage } from '@utils/release-language.util';

type NamedSource = Pick<ContentSource, 'videoCodec'>;

/**
 * Whether a release's name says its video needs converting for this client: 10-bit H.264
 * (Hi10P), which no TV or browser decodes, or H.265 when the client does not decode it itself.
 */
export function namedForConversion(source: NamedSource, decodesHevc: boolean): boolean {
  if (source.videoCodec === VideoCodec.X264_10BIT) return true;
  return (
    !decodesHevc &&
    (source.videoCodec === VideoCodec.X265 || source.videoCodec === VideoCodec.X265_10BIT)
  );
}

/** Sources named for conversion after the rest, each group in its order. */
export function conversionLast<T extends NamedSource>(sources: T[], decodesHevc: boolean): T[] {
  const needs = (source: T) => namedForConversion(source, decodesHevc);
  return [...sources.filter(source => !needs(source)), ...sources.filter(needs)];
}

function qualityRank(source: Pick<ContentSource, 'quality'>): number | null {
  if (!source.quality) return null;
  // 3D releases are full HD.
  return QUALITIES.indexOf(source.quality === '3D' ? QUALITIES[2]! : source.quality);
}

/** A video's frame size, from its probe. */
export interface VideoSize {
  width?: number;
  height?: number;
}

/**
 * A frame size's quality step: 0 for SD, 1 for 720p, 2 for 1080p, 3 for 4K. A wide frame counts
 * by its width ("1920×800" is 1080p), an old 4:3 one by its height ("1440×1080" too).
 */
export function resolutionStep(size: VideoSize | null | undefined): number | null {
  const lines = Math.max(size?.height ?? 0, ((size?.width ?? 0) * 9) / 16);
  if (!lines) return null;
  return lines >= 2000 ? 3 : lines >= 1000 ? 2 : lines >= 700 ? 1 : 0;
}

export interface StandInCheck {
  candidate: Pick<ContentSource, 'broadcasters' | 'languages' | 'quality' | 'videoCodec'>;
  /** The candidate's download, when media-load has one. */
  storage: StorageState | null;
  /** Whether the candidate's file has been probed: then its delivery, not its name, decides. */
  probed: boolean;
  /** The source that needs converting. */
  reference: Pick<ContentSource, 'languages' | 'quality'>;
  decodesHevc: boolean;
  viewerLanguages: readonly string[];
  /**
   * The frame sizes probed, of the candidate's file and the converted one. When both are known
   * they decide the quality step, not the names: an "[1080p]" release may be a DVD upscale.
   */
  sizes?: { candidate: VideoSize | null; reference: VideoSize | null };
}

/**
 * Whether a source can stand in for one that needs converting, so it is played instead:
 *
 * - its swarm is alive (it has seeders) or it is already (being) downloaded;
 * - unprobed, its name does not say it needs converting too;
 * - it is at most one quality step lower (720p for 1080p, not 480p), by the probed frame sizes
 *   when both are known, otherwise by the names; once the converted file's size is known, an
 *   unprobed candidate whose name gives no quality is refused ("[DVD 760x576]");
 * - it is in the viewer's language, unless the converted one is not either.
 */
/**
 * The part of `standsIn` a source's name decides, checked before its file is resolved: at most
 * one quality step lower, and in the viewer's language unless the converted one is not either.
 */
export function namedStandIn(
  candidate: Pick<ContentSource, 'languages' | 'quality'>,
  reference: Pick<ContentSource, 'languages' | 'quality'>,
  viewerLanguages: readonly string[],
  /** The converted file's probed frame size: its real quality, when its name overstates it. */
  referenceSize?: VideoSize | null
): boolean {
  const wanted = resolutionStep(referenceSize) ?? qualityRank(reference);
  const offered = qualityRank(candidate);
  if (wanted !== null && offered !== null && offered < wanted - 1) return false;
  return (
    !madeForOtherLanguage(candidate, viewerLanguages) ||
    madeForOtherLanguage(reference, viewerLanguages)
  );
}

export function standsIn({
  candidate,
  storage,
  probed,
  reference,
  decodesHevc,
  viewerLanguages,
  sizes,
}: StandInCheck): boolean {
  const stored =
    !!storage && (storage.verifiedBytes > 0 || storage.videoComplete || storage.localOnly);
  if (!stored && !((candidate.broadcasters ?? 0) > 0)) return false;
  if (!probed && namedForConversion(candidate, decodesHevc)) return false;
  const probedWanted = resolutionStep(sizes?.reference);
  const probedOffered = resolutionStep(sizes?.candidate);
  const byProbe = probedWanted !== null && probedOffered !== null;
  const wanted = byProbe ? probedWanted : qualityRank(reference);
  const offered = byProbe ? probedOffered : qualityRank(candidate);
  if (probedWanted !== null && probedOffered === null && qualityRank(candidate) === null)
    return false;
  if (wanted !== null && offered !== null && offered < wanted - 1) return false;
  return (
    !madeForOtherLanguage(candidate, viewerLanguages) ||
    madeForOtherLanguage(reference, viewerLanguages)
  );
}
