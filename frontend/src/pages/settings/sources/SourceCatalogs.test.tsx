import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SourceCatalogs } from './SourceCatalogs';

const api = vi.hoisted(() => ({
  previewCatalog: vi.fn(),
  addCatalog: vi.fn(),
  refreshCatalog: vi.fn(),
  removeCatalog: vi.fn(),
  browseCatalog: vi.fn(),
  installCatalogEntry: vi.fn(),
}));
vi.mock('@features/sources/api/sources.api', () => ({
  useGetCatalogsQuery: () => ({ data: [], error: undefined }),
  usePreviewCatalogMutation: () => [api.previewCatalog, { isLoading: false }],
  useAddCatalogMutation: () => [api.addCatalog, { isLoading: false }],
  useRefreshCatalogMutation: () => [api.refreshCatalog, { isLoading: false }],
  useRemoveCatalogMutation: () => [api.removeCatalog, { isLoading: false }],
  useBrowseCatalogMutation: () => [api.browseCatalog, { isLoading: false }],
  useInstallCatalogEntryMutation: () => [api.installCatalogEntry, { isLoading: false }],
}));

const unwrap = (value: unknown) => ({ unwrap: () => Promise.resolve(value) });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('SourceCatalogs', () => {
  it('installs a browsed entry through onAdded', async () => {
    api.browseCatalog.mockReturnValue(
      unwrap({
        entries: [
          {
            catalogId: 'cat:1',
            referenceId: 'r0',
            upstreamId: 'example-addon',
            type: 'stremio',
            name: 'Example addon',
            kind: null,
            version: null,
            manifestUrl: 'https://addon.example/manifest.json',
            configureUrl: null,
            destination: 'https://addon.example/manifest.json',
            instanceCount: 0,
            supportedTypes: [],
            attribution: { name: 'Example Directory', url: 'https://directory.example' },
            installed: false,
            updateAvailable: false,
            available: true,
            unavailableReason: null,
            snapshotAt: '2026-12-22T00:00:00.000Z',
            revision: 'rev1',
          },
        ],
        total: 1,
        counts: { stremio: 1 },
      })
    );
    const view = { id: 'stremio-example-addon', name: 'Example addon' };
    api.installCatalogEntry.mockReturnValue(unwrap(view));
    const onAdded = vi.fn();
    render(<SourceCatalogs onAdded={onAdded} onNotice={vi.fn()} onError={vi.fn()} />);

    expect(await screen.findByText('Example addon')).toBeInTheDocument();
    expect(screen.getByText('Example Directory')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() =>
      expect(api.installCatalogEntry).toHaveBeenCalledWith({
        catalogId: 'cat:1',
        referenceId: 'r0',
        upstreamId: 'example-addon',
        revision: 'rev1',
      })
    );
    expect(onAdded).toHaveBeenCalledWith(view);
  });

  it('previews a catalog URL before adding it', async () => {
    api.browseCatalog.mockReturnValue(unwrap({ entries: [], total: 0, counts: {} }));
    api.previewCatalog.mockReturnValue(
      unwrap({
        hash: 'abc123',
        name: 'catalog.example',
        origins: ['https://catalog.example'],
        references: [{ type: 'stremio', url: null, staticCount: 1, attribution: null }],
      })
    );
    api.addCatalog.mockReturnValue(unwrap({ id: 'cat:1' }));
    const onNotice = vi.fn();
    render(<SourceCatalogs onNotice={onNotice} onError={vi.fn()} />);

    fireEvent.change(screen.getByLabelText('Catalog URL'), {
      target: { value: 'https://catalog.example/list.json' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Preview catalog' }));
    await waitFor(() =>
      expect(api.previewCatalog).toHaveBeenCalledWith({ url: 'https://catalog.example/list.json' })
    );
    expect(await screen.findByText(/catalog\.example/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Add catalog' }));
    await waitFor(() =>
      expect(api.addCatalog).toHaveBeenCalledWith({
        url: 'https://catalog.example/list.json',
        expectedHash: 'abc123',
      })
    );
    expect(onNotice).toHaveBeenCalledWith('Catalog added.');
  });
});

describe('SourceCatalogs pagination', () => {
  it('loads the next page on Show more', async () => {
    const entry = (id: string) => ({
      catalogId: 'cat:1',
      referenceId: 'r0',
      upstreamId: id,
      type: 'stremio',
      name: id,
      kind: null,
      version: null,
      manifestUrl: 'https://addon.example/manifest.json',
      configureUrl: null,
      destination: 'https://addon.example/manifest.json',
      instanceCount: 0,
      supportedTypes: [],
      attribution: null,
      installed: false,
      updateAvailable: false,
      available: true,
      unavailableReason: null,
      snapshotAt: '2026-12-22T00:00:00.000Z',
      revision: 'rev1',
    });
    api.browseCatalog.mockImplementation((args: { offset: number }) =>
      unwrap({
        entries: [entry(args.offset === 0 ? 'first' : 'second')],
        total: 2,
        counts: { stremio: 2 },
      })
    );
    render(<SourceCatalogs onNotice={vi.fn()} onError={vi.fn()} />);
    expect(await screen.findByText('first')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('second')).toBeInTheDocument();
    expect(screen.getByText('first')).toBeInTheDocument();
  });
});

describe('SourceCatalogs requests', () => {
  const page = (name: string) => ({
    entries: [
      {
        catalogId: 'cat:1',
        referenceId: 'r0',
        upstreamId: name,
        type: 'stremio',
        name,
        instanceCount: 0,
        supportedTypes: [],
        available: true,
        revision: 'rev1',
      },
    ],
    total: 1,
    counts: { stremio: 1 },
  });
  const deferred = () => {
    let resolve!: (value: unknown) => void;
    const promise = new Promise(done => (resolve = done));
    return { resolve, result: { unwrap: () => promise } };
  };

  it('ignores an answer to an earlier filter', async () => {
    const slow = deferred();
    api.browseCatalog.mockImplementation((args: { type?: string }) =>
      args.type ? unwrap(page('filtered')) : slow.result
    );
    render(<SourceCatalogs onNotice={vi.fn()} onError={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /^Stremio/ }));
    expect(await screen.findByText('filtered')).toBeInTheDocument();
    await act(async () => slow.resolve(page('unfiltered')));
    expect(screen.queryByText('unfiltered')).not.toBeInTheDocument();
    expect(screen.getByText('filtered')).toBeInTheDocument();
  });

  it('reports a failed browse and retries it', async () => {
    api.browseCatalog.mockReturnValueOnce({ unwrap: () => Promise.reject(new Error('down')) });
    render(<SourceCatalogs onNotice={vi.fn()} onError={vi.fn()} />);
    expect(await screen.findByText('Could not load sources.')).toBeInTheDocument();
    expect(screen.queryByText('No sources match.')).not.toBeInTheDocument();
    api.browseCatalog.mockReturnValue(unwrap(page('recovered')));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('recovered')).toBeInTheDocument();
    expect(screen.queryByText('Could not load sources.')).not.toBeInTheDocument();
  });

  it('drops a preview of a URL that was edited meanwhile', async () => {
    api.browseCatalog.mockReturnValue(unwrap({ entries: [], total: 0, counts: {} }));
    const slow = deferred();
    api.previewCatalog.mockReturnValue(slow.result);
    render(<SourceCatalogs onNotice={vi.fn()} onError={vi.fn()} />);
    const url = screen.getByLabelText('Catalog URL');
    fireEvent.change(url, { target: { value: 'https://a.example/list.json' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview catalog' }));
    await waitFor(() => expect(api.previewCatalog).toHaveBeenCalled());
    fireEvent.change(url, { target: { value: 'https://b.example/list.json' } });
    await act(async () => slow.resolve({ hash: 'a', name: 'A', origins: [], references: [] }));
    expect(screen.queryByRole('button', { name: 'Add catalog' })).not.toBeInTheDocument();
  });
});
