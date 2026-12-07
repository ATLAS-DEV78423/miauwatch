import { describe, expect, it } from 'vitest';

import { mergeCues, parseVtt } from './vtt';

describe('mergeCues', () => {
  it('adds only the cues not already there, in start order', () => {
    const boundary = { start: 117.9, end: 120.87, text: 'Boundary' };
    const existing = [{ start: 10, end: 12, text: 'First' }, boundary];
    const merged = mergeCues(existing, [
      { ...boundary },
      { start: 121, end: 123, text: 'Next' },
      { start: 60, end: 61, text: 'Middle' },
    ]);
    expect(merged.map(cue => cue.text)).toEqual(['First', 'Middle', 'Boundary', 'Next']);
    // The cues already there keep their identity, so a text track does not add them again
    expect(merged[2]).toBe(boundary);
  });

  it('returns the same list when a window brings nothing new', () => {
    const existing = [{ start: 10, end: 12, text: 'First' }];
    expect(mergeCues(existing, [{ start: 10, end: 12, text: 'First' }])).toBe(existing);
  });
});

describe('parseVtt', () => {
  it('drops cue annotations and incomplete tags while decoding entities only once', () => {
    const source =
      'WEBVTT\n\n00:00.000 --> 00:03.000\n<v Speaker><c.green>Hello</c> <00:01.000>&lt;b&gt; &amp;lt; <unfinished';
    expect(parseVtt(source)).toEqual([{ start: 0, end: 3, text: 'Hello <b> &lt;' }]);
  });

  it('handles many unterminated opening delimiters without regex backtracking', () => {
    const source = `WEBVTT\n\n00:00.000 --> 00:03.000\nHello ${'<'.repeat(100_000)}`;
    expect(parseVtt(source)).toEqual([{ start: 0, end: 3, text: 'Hello' }]);
  });
  it('reads cue timings and text', () => {
    const source = [
      'WEBVTT',
      '',
      'NOTE a comment',
      '',
      '1',
      '00:00:01.500 --> 00:00:03.000 line:75%',
      '<i>Hello</i> &amp; welcome',
      'second line',
      '',
      '01:02:03.004 --> 01:02:05.000',
      'Later',
    ].join('\r\n');
    expect(parseVtt(source)).toEqual([
      { start: 1.5, end: 3, text: 'Hello & welcome\nsecond line' },
      { start: 3723.004, end: 3725, text: 'Later' },
    ]);
  });

  it('accepts minutes-only timestamps and skips empty cues', () => {
    expect(parseVtt('WEBVTT\n\n00:10.000 --> 00:12.000\n\n00:13.000 --> 00:14.000\nHi')).toEqual([
      { start: 13, end: 14, text: 'Hi' },
    ]);
  });
});
