/** Bumped when the measurement changes enough that older maps should be measured again. */
export const MEASURE_VERSION = 1;

/**
 * One piece of a sync map: for `tA` in `[aStart, aEnd)`, B carries the same moment at
 * `bStart + (tA − aStart) × rate`. Seconds.
 */
export interface SyncPiece {
  aStart: number;
  aEnd: number;
  bStart: number;
  rate: number;
}

/** A window of A found in B. Seconds, at the window's centre. */
export interface Anchor {
  tA: number;
  tB: number;
  /** Normalized cross-correlation of the match. */
  score: number;
  /** The match's score over the best score elsewhere in B. */
  sharpness: number;
  /** The speed the window was matched at. */
  rate: number;
}

export type Rejection =
  /** No known speed makes the two durations close enough. */
  | 'duration'
  /** Too few windows matched, or they don't line up. */
  | 'no-match'
  /** A line was found, but too weakly to trust. */
  | 'low-confidence'
  /** The pictures don't line up where the audio map puts them. */
  | 'video-disagrees';

export interface SyncResult {
  /** Pieces covering A, in order; empty when rejected. Gaps between pieces have no B audio. */
  pieces: SyncPiece[];
  /** 0 to 1: the share of windows on the map, weighted by how well they matched. */
  confidence: number;
  rejected: Rejection | null;
  method: 'audio-onsets';
  version: number;
  /** Windows tried and anchors found, for diagnostics. */
  windows: number;
  anchors: Anchor[];
  /** Anchors on the map. */
  inliers: number;
  /**
   * Set when the map was measured on one of B's tracks (the bridge) and then moved onto another
   * (the dub) with {@link refineTrack}: how far that track sits from the measured one.
   */
  track?: TrackShift;
  /** Set once the map was checked against both videos ({@link checkWithVideo}). */
  video?: VideoCheck;
}

export interface VideoCheck {
  /**
   * `agrees`: most windows with shot changes found B's pictures where the map puts them;
   * `disagrees`: most didn't (the map is wrong, or B is cut differently); `unconfirmed`: too few
   * windows had shot changes to tell.
   */
  verdict: 'agrees' | 'disagrees' | 'unconfirmed';
  /** Windows compared, those with enough shot changes in A, and those found in B. */
  windows: number;
  usable: number;
  matched: number;
  /**
   * Median seconds B's pictures sit from where the audio map puts them: B's own audio-to-video
   * delay relative to A's. The map is not moved by it (A's pictures play with B's audio).
   */
  skew: number;
  /** Median distance of the matches from `skew`, seconds. */
  spread: number;
  /** Cuts moved onto the shot change both videos show. */
  cutsSnapped: number;
  /**
   * Cuts where more than one shot change fit (no shot change between them to tell them apart):
   * the one nearest the audio's estimate was taken.
   */
  cutsAmbiguous: number;
}

export interface TrackShift {
  /** Seconds added to every piece's `bStart`: positive when the track is later than the bridge. */
  shift: number;
  /** Windows compared, and how many matched near the map. */
  windows: number;
  matched: number;
  /** Median distance of the matches from `shift`, seconds: how well they agree. */
  spread: number;
}

/** Where B is for a moment of A under `pieces`; null in a gap or outside A. */
export function mapTime(pieces: SyncPiece[], tA: number): number | null {
  const piece = pieces.find(p => tA >= p.aStart && tA < p.aEnd);
  return piece ? piece.bStart + (tA - piece.aStart) * piece.rate : null;
}
