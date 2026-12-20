import type { SubtitleCandidateDto } from '@miauwatch/backend';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { SubtitleMenu } from './SubtitleMenu';

const LABELS: Record<string, string> = { en: 'English', it: 'Italian', es: 'Spanish' };

const candidate = (
  id: string,
  language: string,
  provider: SubtitleCandidateDto['provider'],
  hearingImpaired = false
): SubtitleCandidateDto => ({
  id,
  language,
  provider,
  fileId: id,
  languageLabel: LABELS[language.slice(0, 2)] ?? language,
  release: `${id} release`,
  hearingImpaired,
  trusted: false,
  match: 'file',
  filenameSimilarity: 100,
});

const candidates = [
  candidate('embedded-en', 'eng', 'embedded'),
  candidate('file-it', 'it', 'torrent'),
  candidate('file-en', 'en', 'torrent', true),
  candidate('online-en', 'en', 'opensubtitles'),
];

function renderMenu(props: Partial<ComponentProps<typeof SubtitleMenu>> = {}) {
  const handlers = {
    onSearch: vi.fn().mockResolvedValue(true),
    onSelect: vi.fn(),
    onOffsetChange: vi.fn(),
  };
  let current = props;
  const menu = (overrides: Partial<ComponentProps<typeof SubtitleMenu>> = {}) => (
    <SubtitleMenu
      searchPreferences={{ language: 'en' }}
      candidates={candidates}
      configured
      available
      loading={false}
      message=""
      selectedId={null}
      offset={0}
      preferencesKey={null}
      defaultLanguage="it"
      {...handlers}
      {...overrides}
    />
  );
  const view = render(menu(current));
  fireEvent.click(screen.getByRole('button', { name: 'Subtitles', exact: true }));
  return {
    ...handlers,
    rerender: (next: Partial<ComponentProps<typeof SubtitleMenu>>) => {
      current = { ...current, ...next };
      view.rerender(menu(current));
    },
  };
}

const rowNames = (container: HTMLElement) =>
  within(container)
    .getAllByRole('radio')
    .map(radio => radio.getAttribute('aria-label'));

describe('SubtitleMenu', () => {
  it('lists Off and the languages with tracks, the default first, with their counts', () => {
    renderMenu();
    const languages = screen.getByRole('radiogroup', { name: 'Subtitle language' });
    expect(rowNames(languages)).toEqual(['Off', 'Italian', 'English']);
    expect(within(languages).getByRole('radio', { name: 'Off' })).toBeChecked();
    const english = within(languages).getByRole('radio', { name: 'English' });
    expect(english).toHaveTextContent('English (3)');
    expect(english).toHaveAccessibleDescription('3 tracks');
    expect(within(languages).getByRole('button', { name: 'English tracks' })).toBeInTheDocument();
  });

  it('shows a language with its last used track, else its first plain one', () => {
    const { onSelect, rerender } = renderMenu();
    fireEvent.click(screen.getByRole('radio', { name: 'English' }));
    expect(onSelect).toHaveBeenLastCalledWith('embedded-en');

    rerender({ selectedId: 'online-en' });
    expect(screen.getByRole('radio', { name: 'English' })).toBeChecked();
    rerender({ selectedId: 'file-it' });
    fireEvent.click(screen.getByRole('radio', { name: 'English' }));
    expect(onSelect).toHaveBeenLastCalledWith('online-en');
  });

  it('turns subtitles off', () => {
    const { onSelect } = renderMenu({ selectedId: 'file-en' });
    fireEvent.click(screen.getByRole('radio', { name: 'Off' }));
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it("opens a language's tracks, where more are searched for online", async () => {
    const { onSelect, onSearch, rerender } = renderMenu({ selectedId: 'online-en' });
    fireEvent.click(screen.getByRole('button', { name: 'English tracks' }));
    const tracks = screen.getByRole('group', { name: 'Subtitle tracks' });
    expect(within(tracks).getByRole('radio', { name: 'Track 3' })).toBeChecked();
    expect(within(tracks).getByRole('radio', { name: 'Track 1' })).toHaveAccessibleDescription(
      'Embedded · embedded-en release'
    );
    fireEvent.click(within(tracks).getByRole('radio', { name: 'Track 2 · SDH' }));
    expect(onSelect).toHaveBeenCalledWith('file-en');

    const search = screen.getByRole('button', { name: 'Search online' });
    fireEvent.click(search);
    expect(onSearch).toHaveBeenCalledWith('en');
    rerender({ searchingLanguage: 'en' });
    // Busy, not disabled: it keeps the focus, and a second press is ignored
    const searching = screen.getByRole('button', { name: 'Searching…' });
    expect(searching).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(searching);
    expect(onSearch).toHaveBeenCalledTimes(1);
    rerender({ searchingLanguage: null });

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('radiogroup', { name: 'Subtitle language' })).toBeInTheDocument();

    // A search that found nothing online says so
    fireEvent.click(screen.getByRole('button', { name: 'Italian tracks' }));
    fireEvent.click(screen.getByRole('button', { name: 'Search online' }));
    expect(onSearch).toHaveBeenLastCalledWith('it');
    rerender({ searchingLanguage: 'it' });
    rerender({ searchingLanguage: null });
    expect(
      await screen.findByText('No more subtitles found online for this language.')
    ).toBeVisible();
  });

  it('searches a language without tracks, which then works like a listed one', () => {
    const { onSearch, onSelect, rerender } = renderMenu();
    fireEvent.click(screen.getByRole('button', { name: 'More languages' }));
    const more = screen.getByRole('group', { name: 'More languages' });
    expect(within(more).queryByRole('button', { name: 'English' })).toBeNull();
    expect(within(more).queryByRole('radio', { name: 'English' })).toBeNull();
    const spanish = within(more).getByRole('button', { name: 'Spanish' });
    fireEvent.click(spanish);
    expect(onSearch).toHaveBeenCalledWith('es');

    rerender({ searchingLanguage: 'es' });
    expect(within(more).getByRole('button', { name: 'Spanish' })).toHaveAttribute(
      'aria-busy',
      'true'
    );
    const found = [...candidates, candidate('online-es', 'es', 'opensubtitles')];
    rerender({ searchingLanguage: null, candidates: found });
    // Still here, now a language with tracks: the rows are a choice
    expect(more).toHaveAttribute('role', 'radiogroup');
    const tracked = within(more).getByRole('radio', { name: 'Spanish' });
    expect(tracked).toHaveTextContent('Spanish (1)');
    fireEvent.click(tracked);
    expect(onSelect).toHaveBeenCalledWith('online-es');
    fireEvent.click(within(more).getByRole('button', { name: 'Spanish tracks' }));
    expect(screen.getByRole('radio', { name: 'Track 1' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('radiogroup', { name: 'More languages' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(rowNames(screen.getByRole('radiogroup', { name: 'Subtitle language' }))).toContain(
      'Spanish'
    );
  });

  it('says when a language searched for has no subtitles', async () => {
    const { rerender } = renderMenu();
    fireEvent.click(screen.getByRole('button', { name: 'More languages' }));
    fireEvent.click(screen.getByRole('button', { name: 'German' }));
    rerender({ searchingLanguage: 'de' });
    rerender({ searchingLanguage: null });
    expect(await screen.findByRole('button', { name: 'German' })).toHaveAccessibleDescription(
      'No subtitles found for this language.'
    );
  });

  it('forgets a search answered after the panel closed', async () => {
    let answer!: (answered: boolean) => void;
    const { onSearch, rerender } = renderMenu();
    onSearch.mockReturnValue(new Promise(resolve => (answer = resolve)));
    fireEvent.click(screen.getByRole('button', { name: 'More languages' }));
    fireEvent.click(screen.getByRole('button', { name: 'German' }));
    rerender({ searchingLanguage: 'de' });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await act(async () => answer(true));
    rerender({ searchingLanguage: null });

    fireEvent.click(screen.getByRole('button', { name: 'Subtitles', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'More languages' }));
    expect(screen.getByRole('button', { name: 'German' })).toHaveAccessibleDescription(
      'Search online'
    );
  });

  it('keeps a search that rejected one to try again', async () => {
    const { onSearch, rerender } = renderMenu();
    onSearch.mockRejectedValue(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: 'More languages' }));
    fireEvent.click(screen.getByRole('button', { name: 'German' }));
    rerender({ searchingLanguage: 'de' });
    await act(async () => rerender({ searchingLanguage: null }));
    expect(screen.getByRole('button', { name: 'German' })).toHaveAccessibleDescription(
      'Search online'
    );
  });

  it('says nothing was found only after a provider answered', async () => {
    const { onSearch, rerender } = renderMenu({ configured: false });
    // The provider isn't set up (or the search failed): the search stays one to try
    onSearch.mockResolvedValue(false);
    fireEvent.click(screen.getByRole('button', { name: 'More languages' }));
    fireEvent.click(screen.getByRole('button', { name: 'German' }));
    rerender({ searchingLanguage: 'de' });
    await act(async () => rerender({ searchingLanguage: null }));
    expect(screen.getByRole('button', { name: 'German' })).toHaveAccessibleDescription(
      'Search online'
    );
    expect(screen.getByText(/Set up OpenSubtitles/)).toBeInTheDocument();
  });

  it('offers the timing only while a track shows, with its adjustment', () => {
    const { rerender } = renderMenu();
    expect(screen.getByRole('button', { name: /Synchronize subtitles/ })).toBeDisabled();
    rerender({ selectedId: 'file-en', offset: -1.5 });
    const timing = screen.getByRole('button', { name: /Synchronize subtitles/ });
    expect(timing).toHaveTextContent('-1.5s');
    fireEvent.click(timing);
    expect(screen.getByRole('slider', { name: 'Subtitle timing adjustment' })).toBeInTheDocument();
  });

  it('labels a track from this source with its own source label', () => {
    renderMenu({
      candidates: [candidate('http-en', 'en', 'http-source')],
    });
    fireEvent.click(screen.getByRole('button', { name: 'English tracks' }));
    const tracks = screen.getByRole('group', { name: 'Subtitle tracks' });
    expect(within(tracks).getByRole('radio', { name: 'Track 1' })).toHaveAccessibleDescription(
      'From this source · http-en release'
    );
  });

  it('does not say nothing was found online when only a track from this source is at hand', async () => {
    const { onSearch, rerender } = renderMenu({
      candidates: [candidate('http-it', 'it', 'http-source')],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Italian tracks' }));
    fireEvent.click(screen.getByRole('button', { name: 'Search online' }));
    expect(onSearch).toHaveBeenCalledWith('it');
    rerender({ searchingLanguage: 'it' });
    rerender({ searchingLanguage: null });
    // The provider answered, but a non-local track is at hand, so no note
    await act(async () => undefined);
    expect(
      screen.queryByText('No more subtitles found online for this language.')
    ).not.toBeInTheDocument();
  });

  it('draws the sheet over the container it is given', () => {
    const container = document.createElement('div');
    document.body.append(container);
    renderMenu({ container });
    expect(within(container).getByRole('dialog', { name: 'Closed captions' })).toBeInTheDocument();
    container.remove();
  });
});
