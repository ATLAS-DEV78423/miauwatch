import type { RemuxSyncedTrack } from './media-load.js';

/** Sample rate a synced track is built at, so its pieces and silences concatenate. */
const SYNCED_RATE = 48_000;

type Part =
  | { silence: number }
  /** B's span `[from, to)`, re-timed by `rate` to last `span` seconds of A. */
  | { from: number; to: number; rate: number; span: number };

/**
 * What a sync map lays onto A's timeline from `start` to `durationSeconds`: B's spans and the
 * silences between them, in order. Silence before B starts (a negative `bStart`) and across
 * scenes B lacks; nothing past B's last piece (the caller pads to the end).
 */
function parts(
  track: Pick<RemuxSyncedTrack, 'pieces'>,
  durationSeconds: number,
  start: number
): Part[] {
  const out: Part[] = [];
  let cursor = start;
  for (const piece of [...track.pieces].sort((x, y) => x.aStart - y.aStart)) {
    const aEnd = Math.min(piece.aEnd, durationSeconds);
    const aFrom = Math.max(piece.aStart, cursor, piece.aStart - piece.bStart / piece.rate);
    if (aEnd <= aFrom) continue;
    const from = piece.bStart + (aFrom - piece.aStart) * piece.rate;
    const to = piece.bStart + (aEnd - piece.aStart) * piece.rate;
    if (aFrom > cursor) out.push({ silence: aFrom - cursor });
    out.push({ from, to, rate: piece.rate, span: aEnd - aFrom });
    cursor = aEnd;
  }
  return out;
}

/**
 * Where B has to be read from to lay its track onto A from `start` on (seconds of B's own
 * timeline, `lead` earlier so a seek landing a little late still covers it); null when B has
 * nothing past `start`.
 */
export function syncedReadStart(
  track: Pick<RemuxSyncedTrack, 'pieces'>,
  durationSeconds: number,
  start: number,
  lead = 2
): number | null {
  const first = parts(track, durationSeconds, start).find(part => 'from' in part);
  return first && 'from' in first ? Math.max(0, first.from - lead) : null;
}

const seconds = (value: number) => value.toFixed(6);

/**
 * The FFmpeg filter graph laying B's track (from input `input`) onto A's timeline into
 * `[output]`. Each piece of the map takes B's span for it, re-timed by `atempo` (the pitch stays
 * as B has it) and held to exactly the piece's length so rounding never adds up across pieces,
 * with silence where A plays and B has nothing; silence fills the end past B's last moment.
 *
 * From the start (a remux, `start` 0), B is put on its file's timeline as the measurement heard
 * it (`aresample=async=1:first_pts=0`) and the track starts at 0. From `start` on (a live
 * conversion after a seek, run with `-copyts -start_at_zero`, B read from
 * {@link syncedReadStart}), B's frames already carry its file's times and the track is placed at
 * `start` on A's timeline.
 */
export function syncedFilter(
  track: Pick<RemuxSyncedTrack, 'audioIndex' | 'channels' | 'pieces'>,
  input: number,
  durationSeconds: number,
  output: string,
  start = 0
): string {
  const layout = (track.channels ?? 2) >= 6 ? '5.1' : 'stereo';
  const label = output.replace(/\W/g, '');
  const laid = parts(track, durationSeconds, start);
  const spans = laid.filter(part => 'from' in part);
  const chains: string[] = [];
  const labels: string[] = [];
  if (spans.length) {
    const splits = spans.map((_, index) => `[${label}b${index}]`).join('');
    chains.push(
      `[${input}:a:${track.audioIndex}]aresample=async=1${start > 0 ? '' : ':first_pts=0'},` +
        `aformat=sample_fmts=fltp:sample_rates=${SYNCED_RATE}:channel_layouts=${layout},` +
        `asplit=${spans.length}${splits}`
    );
  }
  let span = 0;
  for (const [index, part] of laid.entries()) {
    const name = `[${label}p${index}]`;
    labels.push(name);
    if ('silence' in part) {
      chains.push(
        `anullsrc=r=${SYNCED_RATE}:cl=${layout},atrim=duration=${seconds(part.silence)},` +
          `aformat=sample_fmts=fltp${name}`
      );
      continue;
    }
    const tempo = Math.abs(part.rate - 1) > 1e-9 ? `,atempo=${part.rate.toFixed(9)}` : '';
    chains.push(
      `[${label}b${span++}]atrim=start=${seconds(part.from)}:end=${seconds(part.to)},` +
        `asetpts=PTS-STARTPTS${tempo},apad=whole_dur=${seconds(part.span)},` +
        `atrim=end=${seconds(part.span)}${name}`
    );
  }
  // B never reaches this part of A's timeline: the track is silence
  if (!labels.length) {
    chains.push(`anullsrc=r=${SYNCED_RATE}:cl=${layout},aformat=sample_fmts=fltp[${label}p0]`);
    labels.push(`[${label}p0]`);
  }
  const length = Math.max(0, durationSeconds - start);
  chains.push(
    `${labels.join('')}concat=n=${labels.length}:v=0:a=1,` +
      `apad=whole_dur=${seconds(length)},atrim=end=${seconds(length)}` +
      `${start > 0 ? `,asetpts=PTS+${seconds(start)}/TB` : ''}[${label}]`
  );
  return chains.join(';');
}
