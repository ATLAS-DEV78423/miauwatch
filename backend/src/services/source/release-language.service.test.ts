import { ReleaseLanguageService, storedReleaseName } from './release-language.service';

const detail = (overrides: Record<string, unknown> = {}) => ({
  mediaType: 'tv',
  name: 'Though I Am an Inept Villainess',
  originalLanguage: 'ja',
  genres: [{ id: 16, name: 'Animation' }],
  seasonLayout: 'tmdb',
  ...overrides,
});

describe('ReleaseLanguageService', () => {
  const catalogWith = (getTVShow: jest.Mock) => ({ getMovie: jest.fn(), getTVShow });

  it('builds the title context from the catalog, with names in the languages in use', async () => {
    const getTVShow = jest.fn(async (_id: number, language: string) =>
      language === 'it' ? detail({ name: 'Anche se sono una cattiva' }) : detail()
    );
    const service = new ReleaseLanguageService(catalogWith(getTVShow) as never, {
      languages: async () => ['it'],
    });

    expect(await service.contextFor('show', 5)).toEqual({
      anime: true,
      originalLanguage: 'ja',
      titles: [
        { language: 'en', title: 'Though I Am an Inept Villainess' },
        { language: 'it', title: 'Anche se sono una cattiva' },
      ],
    });
    await service.contextFor('show', 5);
    // Reused while fresh.
    expect(getTVShow).toHaveBeenCalledTimes(2);
  });

  it('reads the name alone for a title the catalog does not know', async () => {
    const service = new ReleaseLanguageService(catalogWith(jest.fn(async () => null)) as never);

    const context = await service.contextFor('show', 5);

    expect(context).toEqual({ anime: false, originalLanguage: null });
    expect(service.estimateColumns('Show.S01E01.MULTi.1080p.WEB', context)).toEqual({
      audioLangEstimate: ['en'],
      subLangEstimate: [],
    });
  });

  it('gives no context while the catalog cannot be reached, and asks again later', async () => {
    const getTVShow = jest
      .fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue(detail());
    const service = new ReleaseLanguageService(catalogWith(getTVShow) as never);

    expect(await service.tryContextFor('show', 5)).toBeNull();
    expect((await service.tryContextFor('show', 5))?.originalLanguage).toBe('ja');
  });
});

describe('storedReleaseName', () => {
  it('reads the magnet link display name', async () => {
    expect(
      await storedReleaseName({
        magnetLink: 'magnet:?xt=urn:btih:abc&dn=Show.S01E01.1080p.WEB%20DUAL',
        file: undefined,
      })
    ).toBe('Show.S01E01.1080p.WEB DUAL');
  });

  it('is null without a display name or a torrent', async () => {
    expect(
      await storedReleaseName({ magnetLink: 'magnet:?xt=urn:btih:abc', file: undefined })
    ).toBeNull();
  });
});
