/**
 * Scores how well release names predict a file's audio languages, against probed files.
 *
 *   bun scripts/score-release-languages.ts [corpus.json] [--errors errors.txt]
 *
 * The corpus (default `../data/language-corpus/corpus.json`, git-ignored: it lists what was
 * watched) holds one row per probed file: the release name, the file path, the probed audio and
 * subtitle streams, and the title's original language, genres and anime layout. Each predictor
 * gives a set of audio languages, or none when it can't tell; a missing prediction counts as a
 * miss in every metric but coverage.
 */
import type { Language } from '@miauwatch/source-metadata-extractor';
import { extractSourceMetadata } from '@miauwatch/source-metadata-extractor';
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';

import { releaseLanguageCode } from '@utils/release-language.util';
import { estimateReleaseLanguages } from '@utils/release-language-estimate.util';
import { probedLanguages, streamLanguageCode } from '@utils/stream-language.util';

interface CorpusRow {
  sourceId: number;
  provider: string;
  name: string | null;
  filePath: string | null;
  kind: 'movie' | 'show' | null;
  title: string | null;
  originalLanguage: string | null;
  genres: number[];
  layout: string | null;
  translations?: Array<{ language: string; title: string }>;
  streams: Array<{ type: 'audio' | 'subtitle'; language: string | null; title: string | null }>;
}

interface Case {
  row: CorpusRow;
  /** The name parsed: the release's, else the file's. */
  name: string;
  anime: boolean;
  original: string | null;
  audio: string[];
  subtitles: string[];
  /** Every audio track names its language: the truth isn't assumed from the original. */
  tagged: boolean;
}

type Predictor = (item: Case) => string[] | null;

/** What the app reads from a name today: its languages, MULTI saying nothing. */
const parsedAudio: Predictor = item => {
  const languages = extractSourceMetadata({ name: item.name, size: 0, files: [] }).language;
  const codes = [
    ...new Set(languages.flatMap((language: Language) => releaseLanguageCode(language) ?? [])),
  ];
  return codes.length ? codes : null;
};

/** The estimate, with what the catalog knows about the title. */
const estimate = (item: Case) =>
  estimateReleaseLanguages(item.name, {
    anime: item.anime,
    originalLanguage: item.original,
    titles: [
      ...(item.row.title ? [{ language: 'en', title: item.row.title }] : []),
      ...(item.row.translations ?? []),
    ],
  });
const estimatedAudio: Predictor = item => {
  const { audio } = estimate(item);
  return audio.length ? audio : null;
};

const PREDICTORS: Record<string, Predictor> = {
  estimate: estimatedAudio,
  'current parser': parsedAudio,
  'current parser, untagged = original': item =>
    parsedAudio(item) ?? (item.original ? [item.original] : null),
  'always original (reference)': item => (item.original ? [item.original] : null),
};

/** Japanese animation, or a show numbered by AniList entry (as `isAnimeDetail`). */
function isAnime(row: CorpusRow): boolean {
  return row.layout === 'anilist' || (row.originalLanguage === 'ja' && row.genres.includes(16));
}

function load(file: string): Case[] {
  const rows = JSON.parse(readFileSync(file, 'utf8')) as CorpusRow[];
  return rows.flatMap(row => {
    const name = row.name ?? (row.filePath ? path.basename(row.filePath) : null);
    if (!name) return [];
    const original = row.originalLanguage ? streamLanguageCode(row.originalLanguage) : null;
    const probed = probedLanguages({
      streams: row.streams.map(stream => ({
        codec_type: stream.type,
        tags: { language: stream.language ?? undefined, title: stream.title ?? undefined },
      })),
    });
    // A sole untagged track is the original language when no tagged track names it, as the player
    // reads it; other untagged tracks stay unresolved (`und`).
    const untagged = row.streams.filter(
      stream =>
        stream.type === 'audio' &&
        !/commentary|commento|kommentar|commentaire|comentario/i.test(stream.title ?? '') &&
        streamLanguageCode(stream.language) === 'und'
    ).length;
    const resolve = untagged === 1 && original !== null && !probed.audio.includes(original);
    const audio = [
      ...new Set(probed.audio.map(code => (code === 'und' && resolve ? original : code))),
    ];
    const tagged = !probed.audio.includes('und');
    return [
      { row, name, anime: isAnime(row), original, audio, subtitles: probed.subtitles, tagged },
    ];
  });
}

const sameSet = (left: string[], right: string[]) =>
  left.length === right.length && left.every(code => right.includes(code));
const percent = (part: number, whole: number) =>
  whole ? `${((part / whole) * 100).toFixed(1).padStart(5)}%` : '    –';

function score(cases: Case[], predict: Predictor, languages: string[]) {
  let covered = 0;
  let exact = 0;
  const counts = new Map(languages.map(code => [code, { tp: 0, fp: 0, fn: 0 }]));
  for (const item of cases) {
    const predicted = predict(item);
    if (predicted) covered++;
    if (predicted && sameSet(predicted, item.audio)) exact++;
    for (const [code, count] of counts) {
      const has = item.audio.includes(code);
      const says = !!predicted?.includes(code);
      if (has && says) count.tp++;
      else if (says) count.fp++;
      else if (has) count.fn++;
    }
  }
  return { covered, exact, counts };
}

/** Embedded subtitles only: those in files beside the video aren't probed. */
function reportSubtitles(cases: Case[]) {
  const counts = new Map<string, { tp: number; fp: number; fn: number }>();
  for (const item of cases) {
    const predicted = estimate(item).subtitles;
    for (const code of new Set([...predicted, ...item.subtitles])) {
      const count = counts.get(code) ?? { tp: 0, fp: 0, fn: 0 };
      counts.set(code, count);
      const has = item.subtitles.includes(code);
      const says = predicted.includes(code);
      if (has && says) count.tp++;
      else if (says) count.fp++;
      else count.fn++;
    }
  }
  console.log(`\n## estimated subtitle languages vs embedded ones (${cases.length} files)`);
  for (const code of ['en', 'fr', 'es', 'it', 'pt']) {
    const { tp, fp, fn } = counts.get(code) ?? { tp: 0, fp: 0, fn: 0 };
    console.log(`${code}: P ${percent(tp, tp + fp)}  R ${percent(tp, tp + fn)}`);
  }
}

function report(label: string, cases: Case[], languages: string[]) {
  console.log(`\n## ${label} (${cases.length} files)`);
  const header = `${'predictor'.padEnd(38)} coverage   exact  ${languages
    .map(code => `${code} P / R`.padStart(15))
    .join('')}`;
  console.log(header);
  for (const [name, predict] of Object.entries(PREDICTORS)) {
    const { covered, exact, counts } = score(cases, predict, languages);
    const perLanguage = languages
      .map(code => {
        const { tp, fp, fn } = counts.get(code)!;
        return `${percent(tp, tp + fp)} /${percent(tp, tp + fn)}`.padStart(15);
      })
      .join('');
    console.log(
      `${name.padEnd(38)} ${percent(covered, cases.length)}  ${percent(exact, cases.length)}  ${perLanguage}`
    );
  }
}

function main() {
  const args = process.argv.slice(2);
  const errorsAt = args.indexOf('--errors');
  const errorsFile = errorsAt >= 0 ? args.splice(errorsAt, 2)[1] : undefined;
  const corpus = args[0] ?? path.resolve(__dirname, '../../data/language-corpus/corpus.json');
  const cases = load(corpus);

  const audioCounts = new Map<string, number>();
  for (const item of cases)
    for (const code of item.audio) audioCounts.set(code, (audioCounts.get(code) ?? 0) + 1);
  const languages = [...audioCounts.entries()]
    .filter(([code, count]) => count >= 2 && code !== 'und')
    .sort((left, right) => right[1] - left[1])
    .map(([code]) => code)
    .slice(0, 7);

  console.log(`# Release-name audio languages vs probed files`);
  console.log(`corpus: ${corpus}`);
  console.log(
    `files: ${cases.length} (${cases.filter(item => item.row.name).length} with a release name, the rest by file name); ` +
      `multi-language audio: ${cases.filter(item => item.audio.length > 1).length}; ` +
      `embedded subtitles: ${cases.filter(item => item.subtitles.length).length}`
  );
  console.log(
    `audio languages: ${[...audioCounts.entries()].map(([code, count]) => `${code} ${count}`).join(', ')}`
  );
  console.log(
    'P = precision (says it has the language and does), R = recall (has it and is said to)'
  );

  report('all', cases, languages);
  report(
    'anime',
    cases.filter(item => item.anime),
    languages
  );
  report(
    'not anime',
    cases.filter(item => !item.anime),
    languages
  );
  // Untagged tracks are read as the original language, which flatters predicting the original.
  report(
    'tracks all tagged',
    cases.filter(item => item.tagged),
    languages
  );
  report(
    'tracks all tagged, not anime',
    cases.filter(item => item.tagged && !item.anime),
    languages
  );

  reportSubtitles(cases);

  if (errorsFile) {
    const lines = cases.flatMap(item => {
      if (!item.tagged) return [];
      const predicted = estimatedAudio(item);
      if (predicted && sameSet(predicted, item.audio)) return [];
      return [
        [
          item.anime ? 'anime' : (item.row.kind ?? '?'),
          `orig=${item.original ?? '?'}`,
          `probed=${item.audio.join('+') || '-'}`,
          `estimate=${predicted?.join('+') ?? 'none'}`,
          `subs=${item.subtitles.join('+') || '-'}`,
          item.row.provider,
          item.name,
        ].join(' | '),
      ];
    });
    writeFileSync(errorsFile, lines.sort().join('\n') + '\n');
    console.log(
      `\n${lines.length} files with tagged tracks the estimate gets wrong: ${errorsFile}`
    );
  }
}

main();
