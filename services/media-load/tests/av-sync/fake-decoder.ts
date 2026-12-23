/**
 * Stands in for FFmpeg in the decode tests: the input is already 16-bit PCM, written to stdout in
 * odd-sized chunks (so samples straddle chunks). FAKE_DECODER_EXIT fails it instead.
 */
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (process.env.FAKE_DECODER_EXIT) {
  process.stderr.write('Stream map matches no streams.\n');
  process.exit(Number(process.env.FAKE_DECODER_EXIT));
}
const pcm = readFileSync(args[args.indexOf('-i') + 1]);
for (let at = 0; at < pcm.length; at += 1001) process.stdout.write(pcm.subarray(at, at + 1001));
