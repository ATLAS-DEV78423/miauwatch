import type { AudioSourceDto } from '@miauwatch/backend';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { AudioMenu, type AudioTrack } from './AudioMenu';

const track = (index: number, language: string | null, channels = 6): AudioTrack => ({
  index,
  language,
  title: null,
  codec: 'aac',
  channels,
  isDefault: index === 0,
});

const source = (id: number, overrides: Partial<AudioSourceDto> = {}): AudioSourceDto => ({
  id,
  quality: 'FHD' as AudioSourceDto['quality'],
  sourceType: 'WEB' as AudioSourceDto['sourceType'],
  videoCodec: 'X264' as AudioSourceDto['videoCodec'],
  size: 2 * 1024 ** 3,
  transport: 'torrent',
  broadcasters: 10,
  watchers: 3,
  releaseLanguages: [],
  audioTracks: null,
  ...overrides,
});

const tracks = [
  track(0, 'eng'),
  track(1, 'eng', 2),
  track(2, 'lit'),
  track(3, 'pol'),
  track(4, 'ita'),
  track(5, 'fre'),
];

const sources = [
  source(1, { releaseLanguages: ['en'] }),
  source(2, { releaseLanguages: ['lt'] }),
  source(3, { audioTracks: [{ language: 'lit', title: null, codec: 'aac', channels: 2 }] }),
  source(4, { releaseLanguages: ['it'] }),
];

function renderMenu(props: Partial<ComponentProps<typeof AudioMenu>> = {}) {
  const handlers = {
    onSearch: vi.fn().mockResolvedValue(true),
    onPlaySource: vi.fn(),
    onSelectTrack: vi.fn(),
  };
  let current = props;
  const menu = (overrides: Partial<ComponentProps<typeof AudioMenu>>) => (
    <AudioMenu
      fileKey="file-a"
      tracks={tracks}
      selectedTrackIndex={0}
      originalLanguage="en"
      defaultLanguage="en"
      sources={sources}
      currentSourceId={1}
      {...handlers}
      {...overrides}
    />
  );
  const view = render(menu(current));
  fireEvent.click(screen.getByRole('button', { name: 'Audio' }));
  return {
    ...handlers,
    rerender: (next: Partial<ComponentProps<typeof AudioMenu>>) => {
      current = { ...current, ...next };
      view.rerender(menu(current));
    },
  };
}

/** Opens the menu again: choosing a language closes it. */
const reopen = () => {
  expect(screen.queryByRole('dialog', { name: 'Audio' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Audio' }));
};

const rowNames = (container: HTMLElement) =>
  within(container)
    .getAllByRole('radio')
    .map(radio => radio.getAttribute('aria-label'));

describe('AudioMenu', () => {
  it("lists every language of the file's tracks and the other sources, the default first", () => {
    renderMenu();
    const languages = screen.getByRole('radiogroup', { name: 'Audio language' });
    expect(rowNames(languages)).toEqual(['English', 'French', 'Italian', 'Lithuanian', 'Polish']);
    const english = within(languages).getByRole('radio', { name: 'English' });
    expect(english).toBeChecked();
    expect(english).toHaveTextContent('English (2)');
    expect(english).toHaveAccessibleDescription('2 tracks in this video');
    // The source playing is not another source
    expect(
      within(languages).getByRole('radio', { name: 'Lithuanian' })
    ).toHaveAccessibleDescription('1 track in this video, 2 other sources');
  });

  it("plays a language's last used track, else its first", () => {
    const { onSelectTrack, rerender } = renderMenu();
    fireEvent.click(screen.getByRole('radio', { name: 'Italian' }));
    expect(onSelectTrack).toHaveBeenLastCalledWith(4);

    rerender({ selectedTrackIndex: 1 });
    rerender({ selectedTrackIndex: 2 });
    reopen();
    fireEvent.click(screen.getByRole('radio', { name: 'English' }));
    expect(onSelectTrack).toHaveBeenLastCalledWith(1);
  });

  it('plays the first other source of a language the file lacks', () => {
    const { onPlaySource, onSelectTrack } = renderMenu({ tracks: [track(0, 'eng')] });
    const lithuanian = screen.getByRole('radio', { name: 'Lithuanian' });
    fireEvent.click(lithuanian);
    expect(onPlaySource).toHaveBeenCalledWith(2, 'lt');
    expect(onSelectTrack).not.toHaveBeenCalled();
    reopen();
    expect(screen.getByRole('radio', { name: 'Lithuanian' })).toHaveTextContent(
      'Switching source…'
    );
  });

  it('stops showing a switch once another session plays, also on the same source', () => {
    const { rerender } = renderMenu({ tracks: [track(0, 'eng')], playbackId: 'first' });
    fireEvent.click(screen.getByRole('radio', { name: 'Lithuanian' }));
    reopen();
    expect(screen.getByRole('radio', { name: 'Lithuanian' })).toHaveTextContent(
      'Switching source…'
    );
    // The chosen source could not play: the player went back to source 1
    rerender({ playbackId: 'again' });
    expect(screen.getByRole('radio', { name: 'Lithuanian' })).not.toHaveTextContent(
      'Switching source…'
    );
  });

  it('plays first a source of the language that plays here, and shows its peers', () => {
    const unplayable = source(6, {
      broadcasters: 50,
      watchers: 9,
      audioTracks: [{ language: 'ita', title: null, codec: 'dts', channels: 6, playsHere: false }],
    });
    const playable = source(7, {
      broadcasters: 4,
      watchers: 1,
      audioTracks: [{ language: 'ita', title: null, codec: 'ac3', channels: 6, playsHere: true }],
    });
    const { onPlaySource } = renderMenu({
      tracks: [track(0, 'eng')],
      sources: [unplayable, playable],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Italian tracks and sources' }));
    const rows = within(screen.getByRole('region', { name: 'Other sources' })).getAllByRole(
      'button',
      { name: '1080p · WEB' }
    );
    expect(rows[0]).toHaveAccessibleDescription(expect.stringContaining('4 seeders, 1 leechers'));
    expect(rows[1]).toHaveAccessibleDescription(
      expect.stringContaining("Can't play on this device")
    );
    expect(rows[1]).toHaveAccessibleDescription(expect.stringContaining('50 seeders, 9 leechers'));

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Italian' }));
    expect(onPlaySource).toHaveBeenCalledWith(7, 'it');
  });

  it('marks a direct link instead of showing peers it does not have', () => {
    renderMenu({
      tracks: [track(0, 'eng')],
      sources: [
        source(8, { transport: 'http', broadcasters: 0, watchers: 0, releaseLanguages: ['it'] }),
      ],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Italian tracks and sources' }));
    const row = within(screen.getByRole('region', { name: 'Other sources' })).getByRole('button', {
      name: '1080p · WEB',
    });
    expect(row).toHaveAccessibleDescription(
      expect.stringContaining('Direct link: streamed from a server, not from peers')
    );
    expect(row).not.toHaveAccessibleDescription(expect.stringContaining('seeders'));
  });

  it('switches a source again for another of its languages, not for the same one', () => {
    const multi = source(5, { releaseLanguages: ['de', 'es'] });
    const { onPlaySource } = renderMenu({
      tracks: [track(0, 'eng')],
      sources: [...sources, multi],
    });
    fireEvent.click(screen.getByRole('radio', { name: 'German' }));
    reopen();
    fireEvent.click(screen.getByRole('radio', { name: 'German' }));
    expect(onPlaySource).toHaveBeenCalledTimes(1);
    reopen();
    fireEvent.click(screen.getByRole('radio', { name: 'Spanish' }));
    expect(onPlaySource).toHaveBeenLastCalledWith(5, 'es');
    expect(onPlaySource).toHaveBeenCalledTimes(2);
  });

  it('marks the languages and tracks the player switches to without reloading', () => {
    renderMenu({
      tracks: tracks.map(item => ({ ...item, switchesInPlace: item.index === 2 })),
    });
    const lithuanian = screen.getByRole('radio', { name: /^Lithuanian/ });
    expect(lithuanian).toHaveTextContent('Switches instantly, without reloading');
    expect(screen.getByRole('radio', { name: /^Polish/ })).not.toHaveTextContent(
      'Switches instantly'
    );

    fireEvent.click(screen.getByRole('button', { name: 'Lithuanian tracks and sources' }));
    const inFile = screen.getByRole('group', { name: 'Audio tracks' });
    expect(
      within(inFile)
        .getByRole('radio', { name: /Track 3/ })
        .closest('label')
    ).toHaveTextContent('Instant');
  });

  it('marks synced tracks, and reports the playing one out of sync', () => {
    const onReportOutOfSync = vi.fn();
    const synced = { ...track(6, 'ita', 2), synced: true, syncedFrom: 9 };
    const { rerender } = renderMenu({ tracks: [...tracks, synced], onReportOutOfSync });
    fireEvent.click(screen.getByRole('button', { name: 'Italian tracks and sources' }));
    const inFile = screen.getByRole('group', { name: 'Audio tracks' });
    expect(
      within(inFile)
        .getByRole('radio', { name: /Track 7/ })
        .closest('label')
    ).toHaveTextContent('Synced');
    // Only while the synced track plays
    expect(screen.queryByRole('button', { name: 'Report out of sync' })).toBeNull();

    rerender({ selectedTrackIndex: 6 });
    fireEvent.click(screen.getByRole('button', { name: 'Report out of sync' }));
    expect(onReportOutOfSync).toHaveBeenCalledWith(synced);
    expect(screen.queryByRole('dialog', { name: 'Audio' })).toBeNull();
  });

  it("opens a language's tracks and sources, where more are searched for", () => {
    const { onPlaySource, onSelectTrack, onSearch, rerender } = renderMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Lithuanian tracks and sources' }));
    const inFile = screen.getByRole('group', { name: 'Audio tracks' });
    fireEvent.click(within(inFile).getByRole('radio', { name: 'Track 3 · Dubbed (5.1)' }));
    expect(onSelectTrack).toHaveBeenCalledWith(2);

    const others = screen.getByRole('region', { name: 'Other sources' });
    const probed = within(others).getAllByRole('button', { name: '1080p · WEB' })[1];
    expect(probed).toHaveAccessibleDescription(
      'Lithuanian · Dubbed (2.0) · x264 · 2 GB 10 seeders, 3 leechers'
    );
    fireEvent.click(probed);
    expect(onPlaySource).toHaveBeenCalledWith(3, 'lt');
    expect(probed).toHaveTextContent('Switching source…');

    fireEvent.click(screen.getByRole('button', { name: 'Search for sources' }));
    expect(onSearch).toHaveBeenCalledWith('lt');
    rerender({ searching: true });
    // Busy, not disabled: it keeps the focus, and a second press is ignored
    const busy = screen.getByRole('button', { name: 'Searching…' });
    expect(busy).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(busy);
    expect(onSearch).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('radiogroup', { name: 'Audio language' })).toBeInTheDocument();
  });

  it('searches a language without sources, which then works like a listed one', () => {
    const { onSearch, onPlaySource, rerender } = renderMenu();
    fireEvent.click(screen.getByRole('button', { name: 'More languages' }));
    const more = screen.getByRole('group', { name: 'More languages' });
    expect(within(more).queryByRole('button', { name: 'Italian' })).toBeNull();
    fireEvent.click(within(more).getByRole('button', { name: 'German' }));
    expect(onSearch).toHaveBeenCalledWith('de');

    rerender({ searching: true });
    expect(within(more).getByRole('button', { name: 'German' })).toHaveAttribute(
      'aria-busy',
      'true'
    );
    rerender({ searching: false, sources: [...sources, source(5, { releaseLanguages: ['de'] })] });
    // Still here, now a language that plays: the rows are a choice
    expect(more).toHaveAttribute('role', 'radiogroup');
    const german = within(more).getByRole('radio', { name: 'German' });
    expect(german).toHaveTextContent('German (1)');
    fireEvent.click(german);
    expect(onPlaySource).toHaveBeenCalledWith(5, 'de');

    reopen();
    expect(rowNames(screen.getByRole('radiogroup', { name: 'Audio language' }))).toContain(
      'German'
    );
  });

  it('says when a language searched for has no sources, only once the search answered', async () => {
    const { onSearch, rerender } = renderMenu();
    fireEvent.click(screen.getByRole('button', { name: 'More languages' }));
    fireEvent.click(screen.getByRole('button', { name: 'Spanish' }));
    rerender({ searching: true });
    rerender({ searching: false });
    expect(await screen.findByRole('button', { name: 'Spanish' })).toHaveAccessibleDescription(
      'No sources found in this language.'
    );

    // A failed search stays one to try again
    onSearch.mockResolvedValue(false);
    fireEvent.click(screen.getByRole('button', { name: 'German' }));
    rerender({ searching: true });
    await act(async () => rerender({ searching: false, searchFailed: true }));
    expect(screen.getByRole('button', { name: 'German' })).toHaveAccessibleDescription(
      'Search for sources'
    );
  });

  it('keeps a search that rejected one to try again', async () => {
    const { onSearch, rerender } = renderMenu();
    onSearch.mockRejectedValue(new Error('discovery failed'));
    fireEvent.click(screen.getByRole('button', { name: 'More languages' }));
    fireEvent.click(screen.getByRole('button', { name: 'German' }));
    rerender({ searching: true });
    await act(async () => rerender({ searching: false }));
    expect(screen.getByRole('button', { name: 'German' })).toHaveAccessibleDescription(
      'Search for sources'
    );
  });

  it("remembers each file's own last track in a language", () => {
    const { onSelectTrack, rerender } = renderMenu();
    rerender({ selectedTrackIndex: 1 });
    // Another file starts in Italian: its English is its first English track
    rerender({ fileKey: 'file-b', selectedTrackIndex: 4 });
    fireEvent.click(screen.getByRole('radio', { name: 'English' }));
    expect(onSelectTrack).toHaveBeenLastCalledWith(0);
  });

  it('remembers the track playing as a new file starts, though it is the same one', () => {
    const { onSelectTrack, rerender } = renderMenu({ selectedTrackIndex: 1 });
    // Another file, its English track 1 still playing: it is that file's last English track
    rerender({ fileKey: 'file-b' });
    rerender({ selectedTrackIndex: 4 });
    fireEvent.click(screen.getByRole('radio', { name: 'English' }));
    expect(onSelectTrack).toHaveBeenLastCalledWith(1);
  });

  it('lists the sources before the video says its tracks', () => {
    renderMenu({ tracks: [], selectedTrackIndex: undefined });
    expect(
      screen.getByText('The audio tracks are known once the video starts.')
    ).toBeInTheDocument();
    expect(rowNames(screen.getByRole('radiogroup', { name: 'Audio language' }))).toEqual([
      'Italian',
      'Lithuanian',
    ]);
  });
});
