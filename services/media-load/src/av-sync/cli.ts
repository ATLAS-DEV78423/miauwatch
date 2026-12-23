/**
 * Measures the sync map between two local files' audio:
 *
 *   bun run src/av-sync/cli.ts <a> <b> [--a-audio N] [--b-audio N] [--b-dub N] [--video] [--json]
 *
 * A is the video source, B the audio source; `--b-audio` picks B's track to compare (its
 * original-language track when it has one: the bridge). `--b-dub` then moves the map onto
 * another of B's tracks (the dub), which can sit a few tens of milliseconds off the bridge.
 * `--video` then checks the map against both files' pictures and moves cuts onto shot changes.
 * FFmpeg comes from `FFMPEG_PATH`, else `ffmpeg` on the path.
 */
import { parseArgs } from 'node:util';

import { onsetEnvelopeOf } from './decode';
import { measureAudio } from './measure';
import { ENVELOPE_RATE } from './onsets';
import { refineTrack } from './track';
import { ffmpegVideo } from './video';
import { checkWithVideo } from './video-check';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'a-audio': { type: 'string', default: '0' },
    'b-audio': { type: 'string', default: '0' },
    'b-dub': { type: 'string' },
    video: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
  },
});

if (positionals.length !== 2) {
  console.error(
    'Usage: bun run src/av-sync/cli.ts <a> <b> [--a-audio N] [--b-audio N] [--b-dub N] [--video] [--json]'
  );
  process.exit(2);
}

const clock = (seconds: number) => {
  const sign = seconds < 0 ? '-' : '';
  const s = Math.abs(seconds);
  return `${sign}${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${(s % 60).toFixed(3).padStart(6, '0')}`;
};

const started = performance.now();
const [a, b] = await Promise.all([
  onsetEnvelopeOf(positionals[0], Number(values['a-audio'])),
  onsetEnvelopeOf(positionals[1], Number(values['b-audio'])),
]);
const decoded = performance.now();
const bridged = measureAudio(a, b);
const dubbed =
  values['b-dub'] === undefined
    ? bridged
    : refineTrack(a, await onsetEnvelopeOf(positionals[1], Number(values['b-dub'])), bridged);
const result = values.video
  ? await checkWithVideo(dubbed, ffmpegVideo(positionals[0]), ffmpegVideo(positionals[1]))
  : dubbed;
const measured = performance.now();

if (values.json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(
    `A ${clock(a.length / ENVELOPE_RATE)}, B ${clock(b.length / ENVELOPE_RATE)}; ` +
      `decoded in ${((decoded - started) / 1000).toFixed(1)}s, measured in ${((measured - decoded) / 1000).toFixed(1)}s`
  );
  console.log(
    `${result.inliers} of ${result.windows} windows on the map (${result.anchors.length} matched), ` +
      `confidence ${result.confidence.toFixed(2)}`
  );
  if (result.rejected) console.log(`Rejected: ${result.rejected}`);
  if (result.track)
    console.log(
      `Dub track ${(result.track.shift * 1000).toFixed(0)} ms from the bridge ` +
        `(${result.track.matched} of ${result.track.windows} windows, spread ${(result.track.spread * 1000).toFixed(0)} ms)`
    );
  if (result.video)
    console.log(
      `Video ${result.video.verdict}: ${result.video.matched} of ${result.video.usable} windows ` +
        `with shot changes found (${result.video.windows} tried), B's pictures ` +
        `${(result.video.skew * 1000).toFixed(0)} ms from its audio, ` +
        `${result.video.cutsSnapped} cuts moved onto shot changes`
    );
  for (const piece of result.pieces)
    console.log(
      `A ${clock(piece.aStart)} → ${clock(piece.aEnd)}  ⇒  B from ${clock(piece.bStart)} ` +
        `(offset ${(piece.bStart - piece.aStart).toFixed(3)}s, rate ${piece.rate.toFixed(6)})`
    );
}
