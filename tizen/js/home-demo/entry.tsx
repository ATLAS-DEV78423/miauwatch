// Phase 1's exit check (docs/plans/react-native-plan.md): the spike's Home, on the `react-native`
// API. Same data and auth (the frontend's backend client, TV token transport, refresh on 401),
// same geometry and animations as the spike's run 10, but laid out with flexbox by Yoga instead of
// absolute positions, and animated with Animated's native driver instead of the spike's
// `transition` prop. The TV runtime times every key itself (JsHost's key-to-screen stats).
import { formatTimeRemaining } from '@features/auth/lib/formatTimeRemaining';
import { qrApprovalUrl } from '@features/auth/lib/qrApprovalUrl';
import type {
  ListDto,
  ListResponse,
  ListsPageResponse,
  LoginResponse,
  MediaDto,
  QrLoginClaimPending,
  QrLoginResponse,
} from '@miauwatch/backend';
import { HERO_SHADE } from '@pages/home/hero/heroShade.metrics';
import { getHeroBackdropLayout, getHeroTextGeometry } from '@pages/home/hero-backdrop-layout';
import { HOME_VH } from '@pages/home/homeLayout';
import { authenticatedRequest } from '@shared/api/authenticated-request';
import { backendClient } from '@shared/api/backend-client';
import { collectionGeometry, itemExtent } from '@shared/design-system/carousel/collectionGeometry';
import {
  outlineDistanceRem,
  tileMetrics,
} from '@shared/design-system/collection-tile/collectionTile.metrics';
import { artworkUrl, cardImageUrl, getMediaTitle } from '@shared/lib/media.utils';
import ErrorCorrectLevel from 'qr.js/lib/ErrorCorrectLevel';
import QRCodeImpl from 'qr.js/lib/QRCode';
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  Animated,
  AppRegistry,
  Easing,
  type GradientLayer,
  Image,
  StyleSheet,
  Text,
  useTVEventHandler,
  View,
} from 'react-native';

const SESSION_KEY = 'miauwatch.session';
const WIDTH = 1920;
const HEIGHT = 1080;
const vh = (n: number) => (n / 100) * HEIGHT;
const now = () => performance.now();

// Home's geometry: the design system's collection geometry and Home's row sizes (home-layout.ts).
const geometry = collectionGeometry({ width: WIDTH, height: HEIGHT });
const CARD_W = geometry.itemWidth;
const CARD_H = (CARD_W * 9) / 16;
const STEP = geometry.itemWidth + geometry.gap;
const ROW_HEIGHT = vh(33);
const ROWS_TOP = vh(42 + 6);
const ROW_TITLE = vh(5);
const CARDS_TOP = vh(5 + 1);
const HERO_HEIGHT = vh(55);
const MOUNTED_ROWS = 3;
const CARDS_BEFORE = 1;
const CARDS_AFTER = 1;
const MAX_ROWS = 12;

const PAGE = '#000';
const SLIDE_MS = 250;
const ROWS_MS = 300;
const EASE = Easing.out(Easing.cubic);
// The main app's tile: frame radius, and the focus outline around it (width, distance, radius).
const REM = 16;
const CARD_RADIUS = parseFloat(tileMetrics.radius) * REM;
const RING = outlineDistanceRem * REM;
const RING_WIDTH = parseFloat(tileMetrics.outlineWidth) * REM;
const RING_RADIUS = CARD_RADIUS + RING;

// --- Data (the frontend's client and auth) -------------------------------------------------------

async function getLists(session: string) {
  return authenticatedRequest<ListsPageResponse>({
    requestFn: () =>
      backendClient.api.lists.$get(
        { query: { page: '0', limit: '20' } },
        { headers: { 'X-Session-Id': session } }
      ),
    session,
    errorContext: 'lists',
  });
}

async function getList(session: string, slug: string) {
  return authenticatedRequest<ListResponse>({
    requestFn: () =>
      backendClient.api.list[':slug'].$get(
        { param: { slug }, query: { lang: 'en', page: '0', limit: '20', priority: 'visible' } },
        { headers: { 'X-Session-Id': session } }
      ),
    session,
    errorContext: `list ${slug}`,
  });
}

function cardArtwork(media: MediaDto): string {
  const type = media._type === 'movie' ? 'movie' : 'tv';
  if (media.backdrop && (media.logo || getMediaTitle(media))) {
    return cardImageUrl(type, media.mediaId, media.artworkRevision ?? 0, CARD_W);
  }
  return artworkUrl(media.backdrop, 'card', CARD_W);
}

// --- Focus store ----------------------------------------------------------------------------------
// Focus lives outside React; each component subscribes to the slice it draws, so a key re-renders
// only what changes. The hero follows focus once it settles (like the real Home's debounced hero).

interface Focus {
  row: number;
  cols: number[];
}

const HERO_SETTLE_MS = 300;
let focus: Focus = { row: 0, cols: [] };
let heroFocus = { row: 0, col: 0 };
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const useFocus = <T,>(select: () => T): T => useSyncExternalStore(subscribe, select);

let heroTimer: ReturnType<typeof setTimeout> | undefined;
function setFocus(next: Focus) {
  focus = next;
  listeners.forEach(listener => listener());
  clearTimeout(heroTimer);
  heroTimer = setTimeout(() => {
    heroFocus = { row: focus.row, col: focus.cols[focus.row] };
    listeners.forEach(listener => listener());
  }, HERO_SETTLE_MS);
}

let homeLists: ListDto[] = [];
let homeItems: Record<string, MediaDto[]> = {};

// The ring never moves: the focused card is always its row track's first slot.
function handleKey(key: string) {
  const row = focus.row;
  const count = homeItems[homeLists[row]?.slug]?.length ?? 0;
  const cols = focus.cols.slice();
  let next = row;
  if (key === 'right' && cols[row] < count - 1) cols[row]++;
  else if (key === 'left' && cols[row] > 0) cols[row]--;
  else if (key === 'down' && row < homeLists.length - 1) next = row + 1;
  else if (key === 'up' && row > 0) next = row - 1;
  else return;
  setFocus({ row: next, cols });
}

/** An Animated.Value that eases to `target` whenever it changes (starting there on mount). */
function useSlide(target: number, duration: number) {
  const value = useRef<Animated.Value | null>(null);
  if (!value.current) value.current = new Animated.Value(target);
  useLayoutEffect(() => {
    Animated.timing(value.current!, {
      toValue: target,
      duration,
      easing: EASE,
      useNativeDriver: true,
    }).start();
  }, [target, duration]);
  return value.current;
}

// --- Rows -----------------------------------------------------------------------------------------

// Cards depend only on their media, so scrolling mounts new cards and re-renders none.
const Card = memo(function Card({ media }: { media: MediaDto }) {
  return (
    <View
      style={{
        width: CARD_W,
        height: CARD_H,
        backgroundColor: '#1f2937',
        borderRadius: CARD_RADIUS,
        // Corner caps in the page's colour instead of a mask per card.
        experimental_cornerColor: PAGE,
      }}
    >
      <Image style={StyleSheet.absoluteFill} source={{ uri: cardArtwork(media) }} />
    </View>
  );
});

// The mounted window of cards moves in chunks, so most scrolls re-render no cards at all: only the
// track's translateX changes. The track starts at the first mounted card's place.
const WINDOW_CHUNK = 4;
const Cards = memo(function Cards({ items, base }: { items: MediaDto[]; base: number }) {
  const from = Math.max(0, base - CARDS_BEFORE);
  const to = Math.min(items.length - 1, base + WINDOW_CHUNK - 1 + geometry.perPage + CARDS_AFTER);
  const cards = [];
  for (let i = from; i <= to; i++)
    cards.push(<Card key={`${items[i]._type}:${items[i].id}`} media={items[i]} />);
  return (
    <View
      style={{
        flexDirection: 'row',
        gap: geometry.gap,
        paddingLeft: itemExtent(from, geometry).start,
      }}
    >
      {cards}
    </View>
  );
});

const Row = memo(function Row({
  list,
  items,
  index,
}: {
  list: ListDto;
  items: MediaDto[] | undefined;
  index: number;
}) {
  const focused = useFocus(() => focus.row === index);
  const first = useFocus(() => focus.cols[index] ?? 0);
  const base = Math.floor(first / WINDOW_CHUNK) * WINDOW_CHUNK;
  const translateX = useSlide(-first * STEP, SLIDE_MS);
  return (
    <View style={{ height: ROW_HEIGHT }}>
      <Text style={[styles.rowTitle, { color: focused ? '#f9fafb' : '#9ca3af' }]} numberOfLines={1}>
        {list.name}
      </Text>
      {items ? (
        <Animated.View
          style={{ marginTop: CARDS_TOP - ROW_TITLE, height: CARD_H, transform: [{ translateX }] }}
        >
          <Cards items={items} base={base} />
        </Animated.View>
      ) : (
        <Text style={styles.loading}>Loading…</Text>
      )}
    </View>
  );
});

// Fixed on screen over the focused row's first slot; drawn once.
function Ring() {
  return <View style={styles.ring} />;
}

// --- Hero: the main app's backdrop placement and shade (heroShade.art.ts), as native gradients ---

const DETAILS_LEFT = geometry.peek;
const heroText = getHeroTextGeometry(WIDTH, DETAILS_LEFT);
const backdrop = getHeroBackdropLayout(WIDTH, DETAILS_LEFT)!;
const BACKDROP_HEIGHT = (backdrop.width * 9) / 16;
// object-position: the backdrop's focus point (targetY) stays where the hero shows it.
const BACKDROP_TOP = -(BACKDROP_HEIGHT - HERO_HEIGHT) * backdrop.targetY;
const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

// The layers paintHeroShade draws with canvas 2D, in the same order (bottom, side, radial, band).
function heroShade(width: number, height: number): GradientLayer[] {
  const at = (fromFree: number) => heroText.textRight + fromFree * heroText.freeWidth;
  const { side, radial, band } = HERO_SHADE;
  const bandTop = vh(band.topVh);
  const bandHeight = vh(band.heightVh);
  const bandLeft = at(band.leftFree);
  return [
    { type: 'linear', x0: 0, y0: height, x1: 0, y1: 0, stops: HERO_SHADE.bottom },
    {
      type: 'linear',
      x0: 0,
      y0: 0,
      x1: width,
      y1: 0,
      stops: [
        [0, side.color],
        [clamp01(backdrop.left / width), side.color],
        [
          clamp01((backdrop.left + heroText.detailsWidth * side.edgeFade) / width),
          side.edgeFadeColor,
        ],
        [clamp01(at(side.midFree) / width), side.midColor],
        [clamp01(at(side.endFree) / width), 'rgba(3,5,13,0)'],
      ],
    },
    {
      type: 'radial',
      cx: at(radial.centerFree),
      cy: 0,
      rx: width * radial.radiusX,
      ry: height * radial.radiusY,
      stops: radial.stops,
    },
    {
      type: 'linear',
      x0: 0,
      y0: bandTop,
      x1: 0,
      y1: bandTop + bandHeight,
      stops: band.stops,
      rect: { left: bandLeft, top: bandTop, width: width - bandLeft, height: bandHeight },
    },
  ];
}
const HERO_SHADE_LAYERS = heroShade(WIDTH, HERO_HEIGHT);

// The backdrop is keyed by media, so each settled focus mounts a new Image that fades in natively.
const Hero = memo(function Hero({ media }: { media: MediaDto | undefined }) {
  const year =
    media && (media._type === 'movie' ? media.releaseDate : media.firstAirDate)?.slice(0, 4);
  return (
    <View style={styles.hero}>
      {media?.backdrop ? (
        <Image
          key={`${media._type}:${media.id}`}
          style={styles.backdrop}
          source={{ uri: artworkUrl(media.backdrop, 'backdrop', WIDTH) }}
        />
      ) : null}
      <View style={[StyleSheet.absoluteFill, { experimental_gradients: HERO_SHADE_LAYERS }]} />
      {media ? (
        <View style={styles.details}>
          <Text style={styles.title} numberOfLines={1}>
            {getMediaTitle(media)}
          </Text>
          <Text style={styles.meta} numberOfLines={1}>
            {[
              year,
              media.rating ? `★ ${media.rating.toFixed(1)}` : '',
              media.genres.slice(0, 3).join(', '),
            ]
              .filter(Boolean)
              .join('  ·  ')}
          </Text>
          <Text style={styles.overview} numberOfLines={4}>
            {media.overview}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

function HeroSlot({ lists, items }: { lists: ListDto[]; items: Record<string, MediaDto[]> }) {
  const row = useFocus(() => heroFocus.row);
  const col = useFocus(() => heroFocus.col);
  const list = lists[row];
  return <Hero media={list ? items[list.slug]?.[col] : undefined} />;
}

// --- Home -----------------------------------------------------------------------------------------

// The rows' viewport starts where the main app's rows container does (rowsTop) and fades the rows in
// with its mask (homePage.css.ts), so rows sliding up fade into the hero.
const VIEW_TOP = vh(HOME_VH.rowsTop);
const ROWS_OFFSET = ROWS_TOP - VIEW_TOP;
const VIEWPORT_HEIGHT = HEIGHT - VIEW_TOP;
const ROWS_MASK: GradientLayer[] = [
  {
    type: 'linear',
    x0: 0,
    y0: 0,
    x1: 0,
    y1: VIEWPORT_HEIGHT,
    stops: [
      [HOME_VH.rowsFadeFrom / (100 - HOME_VH.rowsTop), 'rgba(0,0,0,0)'],
      [HOME_VH.rowsFadeTo / (100 - HOME_VH.rowsTop), '#000'],
    ],
  },
];
// The carousel's edges: the peeking cards fade into the page. Static, never animated.
const edgeFade = (toRight: boolean): GradientLayer[] => [
  {
    type: 'linear',
    x0: toRight ? 0 : geometry.peek,
    y0: 0,
    x1: toRight ? geometry.peek : 0,
    y1: 0,
    stops: [
      [0, PAGE],
      [1, 'rgba(0,0,0,0)'],
    ],
  },
];

const requested = new Set<string>();
type SetItems = (
  update: (current: Record<string, MediaDto[]>) => Record<string, MediaDto[]>
) => void;

// A row's request, tried again on its own after a failure (2 s, then 4 s): up to this many times
// in all. The slug stays requested meanwhile, so keys don't start a second one; after the last
// try it's released, and the next focus move or OK asks again (with one row, only OK can).
const LIST_ATTEMPTS = 3;
function fetchList(session: string, slug: string, setItems: SetItems, attempt = 1) {
  const start = now();
  const failed = (reason: string) => {
    console.warn(`list ${slug} failed (${attempt}/${LIST_ATTEMPTS}): ${reason}`);
    if (attempt < LIST_ATTEMPTS) {
      setTimeout(() => fetchList(session, slug, setItems, attempt + 1), 2000 * attempt);
    } else {
      requested.delete(slug);
    }
  };
  getList(session, slug)
    .then(result => {
      if ('error' in result) {
        failed(`${result.error.status} ${result.error.data}`);
        return;
      }
      console.log(
        `GET /api/list/${slug}: ${(now() - start).toFixed(0)} ms, ${result.data.results.length} items`
      );
      setItems(current => ({ ...current, [slug]: result.data.results }));
    })
    .catch(error => failed(String(error)));
}

// The rows' vertical track: the only component that follows the focused row, so Up/Down re-renders
// it and the two Rows whose focus changed, not Home.
const RowsTrack = memo(function RowsTrack({
  session,
  lists,
  items,
  setItems,
  retry,
}: {
  session: string;
  lists: ListDto[];
  items: Record<string, MediaDto[]>;
  setItems: SetItems;
  /** Bumped by OK: rows that gave up are asked for again. */
  retry: number;
}) {
  const row = useFocus(() => focus.row);
  const translateY = useSlide(-row * ROW_HEIGHT, ROWS_MS);
  // The mounted rows follow focus after the slide, in their own commit: Up/Down then only moves rows
  // that already exist. If focus outruns the window it catches up at once.
  const [mountedRow, setMountedRow] = useState(0);
  const windowRow = Math.abs(row - mountedRow) <= 1 ? mountedRow : row;
  useEffect(() => {
    if (row === mountedRow) return undefined;
    const timer = setTimeout(() => setMountedRow(row), ROWS_MS + 50);
    return () => clearTimeout(timer);
  }, [row, mountedRow]);

  // Rows around the focused one are fetched (Home's prefetch window), after the key's commit.
  useEffect(() => {
    const timer = setTimeout(() => {
      for (let r = Math.max(0, row - 1); r <= Math.min(lists.length - 1, row + 3); r++) {
        const slug = lists[r].slug;
        if (items[slug] || requested.has(slug)) continue;
        requested.add(slug);
        fetchList(session, slug, setItems);
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [row, items, lists, session, setItems, retry]);

  // Mounted: two rows above the window's row and three below; the first one's margin keeps every
  // row at its index's place in the track.
  const first = Math.max(0, windowRow - 2);
  const rows = [];
  for (let r = first; r < Math.min(lists.length, windowRow + MOUNTED_ROWS + 1); r++) {
    rows.push(<Row key={lists[r].slug} list={lists[r]} items={items[lists[r].slug]} index={r} />);
  }
  return (
    <Animated.View
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        top: ROWS_OFFSET,
        transform: [{ translateY }],
      }}
    >
      <View style={{ marginTop: first * ROW_HEIGHT }}>{rows}</View>
    </Animated.View>
  );
});

// The TV's benchmark (bench=true in res/config.txt) starts on "home ready": the rows it moves
// through have loaded. "home empty" means there's nothing to move through.
const BENCH_ROWS = 3;

function Home({ session, lists }: { session: string; lists: ListDto[] }) {
  const [items, setItems] = useState<Record<string, MediaDto[]>>({});
  homeLists = lists;
  homeItems = items;
  const [retry, setRetry] = useState(0);
  useTVEventHandler(event => {
    if (event.eventType === 'select') setRetry(n => n + 1);
    else handleKey(event.eventType);
  });
  const reported = useRef(false);
  useEffect(() => {
    if (reported.current) return;
    const first = lists.slice(0, BENCH_ROWS);
    if (!first.every(list => items[list.slug])) return;
    reported.current = true;
    console.log(first.some(list => items[list.slug].length) ? 'home ready' : 'home empty');
  }, [items, lists]);
  return (
    <View style={styles.page}>
      <HeroSlot lists={lists} items={items} />
      <View style={styles.viewport}>
        <RowsTrack
          session={session}
          lists={lists}
          items={items}
          setItems={setItems}
          retry={retry}
        />
        <View style={[styles.edge, { left: 0, experimental_gradients: EDGE_START }]} />
        <View style={[styles.edge, { right: 0, experimental_gradients: EDGE_END }]} />
        <Ring />
      </View>
    </View>
  );
}
const EDGE_START = edgeFade(true);
const EDGE_END = edgeFade(false);

// --- QR login (when there is no stored session) ---------------------------------------------------

/** The code's dark modules as runs per row: [start, length] in modules. */
function qrRuns(value: string): { size: number; rows: [number, number][][] } {
  const qr = new QRCodeImpl(-1, ErrorCorrectLevel.M);
  qr.addData(value);
  qr.make();
  const modules: boolean[][] = qr.modules;
  const rows = modules.map(row => {
    const runs: [number, number][] = [];
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue;
      if (runs.length && runs[runs.length - 1][0] + runs[runs.length - 1][1] === x)
        runs[runs.length - 1][1]++;
      else runs.push([x, 1]);
    }
    return runs;
  });
  return { size: modules.length, rows };
}

const QR_SIZE = 480;
const QR_RETRIES = 3;

// One View per dark run; whole-pixel modules so no row blurs into the next.
function QRCode({ value }: { value: string }) {
  const { size, rows } = useMemo(() => qrRuns(value), [value]);
  const cell = Math.floor(QR_SIZE / size);
  return (
    <View style={{ width: cell * size, height: cell * size }}>
      {rows.map((runs, y) => (
        <View key={y} style={{ height: cell, flexDirection: 'row' }}>
          {runs.map(([x, length], i) => (
            <View
              key={x}
              style={{
                marginLeft: (x - (i ? runs[i - 1][0] + runs[i - 1][1] : 0)) * cell,
                width: length * cell,
                backgroundColor: '#000',
              }}
            />
          ))}
        </View>
      ))}
    </View>
  );
}

function Login({ onSession }: { onSession: (session: string) => void }) {
  const [code, setCode] = useState<{ data: QrLoginResponse; url: string } | null>(null);
  const [left, setLeft] = useState(0);
  const [status, setStatus] = useState('Getting a code…');
  // Bumped to ask for a new code: when one expires, or after a failed request.
  const [attempt, setAttempt] = useState(0);
  // Failed requests in a row: retried on their own up to QR_RETRIES times, then on OK.
  const failures = useRef(0);
  const [gaveUp, setGaveUp] = useState(false);
  useTVEventHandler(event => {
    if (gaveUp && event.eventType === 'select') {
      failures.current = 0;
      setGaveUp(false);
      setStatus('Getting a code…');
      setAttempt(n => n + 1);
    }
  });

  useEffect(() => {
    let retry: ReturnType<typeof setTimeout> | undefined;
    backendClient.api.auth.qr
      .$post()
      .then(r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<QrLoginResponse>;
      })
      .then(data => {
        failures.current = 0;
        setCode({ data, url: qrApprovalUrl(data.approvalPath) });
        setStatus('Scan with a phone signed in to Miauwatch');
      })
      .catch(error => {
        failures.current++;
        if (failures.current <= QR_RETRIES) {
          setStatus(`Failed: ${error}. Trying again in 5 s…`);
          retry = setTimeout(() => setAttempt(n => n + 1), 5000);
        } else {
          setGaveUp(true);
          setStatus(`Failed: ${error}. Press OK to try again.`);
        }
      });
    return () => clearTimeout(retry);
  }, [attempt]);

  useEffect(() => {
    if (!code) return undefined;
    const expiresAt = new Date(code.data.expiresAt).getTime();
    let lastPoll = 0;
    let polling = false;
    const interval = setInterval(() => {
      const remaining = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
      setLeft(remaining);
      if (remaining === 0) {
        // Expired: stop polling this request and get a new code (and QR).
        clearInterval(interval);
        setCode(null);
        setStatus('Code expired, getting a new one…');
        setAttempt(n => n + 1);
        return;
      }
      if (polling || Date.now() - lastPoll < code.data.pollInterval * 1000) return;
      polling = true;
      lastPoll = Date.now();
      backendClient.api.auth.qr[':requestId'].claim
        .$post({
          param: { requestId: code.data.requestId },
          json: { claimToken: code.data.claimToken },
        })
        .then(r => r.json() as Promise<LoginResponse | QrLoginClaimPending>)
        .then(body => {
          if ('session' in body) {
            clearInterval(interval);
            onSession(body.session);
          }
        })
        .catch(error => console.warn(`claim failed: ${error}`))
        .then(() => {
          polling = false;
        });
    }, 1000);
    return () => clearInterval(interval);
  }, [code, onSession]);

  return (
    <View style={styles.screen}>
      <Text style={styles.brand}>Miauwatch</Text>
      <View style={{ flexDirection: 'row', marginTop: 80, gap: 80 }}>
        <View style={styles.qrFrame}>{code ? <QRCode value={code.url} /> : null}</View>
        <Text style={styles.status}>{status}</Text>
      </View>
      {code ? (
        <Text style={styles.expires}>{`Expires in ${formatTimeRemaining(left)}`}</Text>
      ) : null}
    </View>
  );
}

// --- Start --------------------------------------------------------------------------------------

type Screen =
  | { kind: 'message'; text: string }
  | { kind: 'login' }
  | { kind: 'home'; session: string; lists: ListDto[] };

function App() {
  const [screen, setScreen] = useState<Screen>({ kind: 'message', text: 'Loading lists…' });

  const showHome = async (session: string) => {
    setScreen({ kind: 'message', text: 'Loading lists…' });
    const start = now();
    const lists = await getLists(session);
    if ('error' in lists) {
      setScreen({ kind: 'login' });
      return;
    }
    console.log(
      `GET /api/lists: ${(now() - start).toFixed(0)} ms, ${lists.data.results.length} lists`
    );
    const shown = lists.data.results.slice(0, MAX_ROWS);
    focus = { row: 0, cols: shown.map(() => 0) };
    setScreen({ kind: 'home', session, lists: shown });
  };

  useEffect(() => {
    const stored = localStorage.getItem(SESSION_KEY);
    if (stored) showHome(stored);
    else setScreen({ kind: 'login' });
  }, []);

  useEffect(() => {
    // Startup's end in the TV's log (the benchmark waits for "home ready").
    if (screen.kind === 'home') console.log('home first render');
  }, [screen]);

  if (screen.kind === 'login') {
    return (
      <Login
        onSession={session => {
          localStorage.setItem(SESSION_KEY, session);
          console.log('signed in with the QR code');
          showHome(session);
        }}
      />
    );
  }
  if (screen.kind === 'home') return <Home session={screen.session} lists={screen.lists} />;
  return (
    <View style={styles.screen}>
      <Text style={styles.status}>{screen.text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { width: WIDTH, height: HEIGHT, backgroundColor: PAGE },
  screen: {
    width: WIDTH,
    height: HEIGHT,
    backgroundColor: '#0b0f19',
    paddingLeft: 120,
    paddingTop: 90,
  },
  brand: { fontSize: 64, color: '#f9fafb' },
  qrFrame: {
    width: 560,
    height: 560,
    backgroundColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  status: { fontSize: 36, color: '#e5e7eb', marginTop: 40, width: 1000 },
  expires: { fontSize: 32, color: '#9ca3af', marginTop: 30 },
  hero: {
    position: 'absolute',
    left: 0,
    top: 0,
    width: WIDTH,
    height: HERO_HEIGHT,
    overflow: 'hidden',
  },
  backdrop: {
    position: 'absolute',
    left: backdrop.left,
    top: BACKDROP_TOP,
    width: backdrop.width,
    height: BACKDROP_HEIGHT,
  },
  details: { marginLeft: DETAILS_LEFT, marginTop: vh(10), width: heroText.detailsWidth, gap: 10 },
  title: { fontSize: 56, color: '#f9fafb' },
  meta: { fontSize: 24, color: '#9ca3af' },
  overview: { fontSize: 24, lineHeight: 34, color: '#d1d5db' },
  viewport: {
    position: 'absolute',
    left: 0,
    top: VIEW_TOP,
    width: WIDTH,
    height: VIEWPORT_HEIGHT,
    experimental_mask: ROWS_MASK,
  },
  rowTitle: { marginLeft: geometry.peek, height: ROW_TITLE, width: 1200, fontSize: 30 },
  loading: {
    marginLeft: geometry.peek,
    marginTop: CARDS_TOP - ROW_TITLE + 80,
    fontSize: 24,
    color: '#6b7280',
  },
  edge: { position: 'absolute', top: 0, width: geometry.peek, height: VIEWPORT_HEIGHT },
  ring: {
    position: 'absolute',
    left: itemExtent(0, geometry).start - RING,
    top: ROWS_OFFSET + CARDS_TOP - RING,
    width: CARD_W + 2 * RING,
    height: CARD_H + 2 * RING,
    borderColor: '#ffffff',
    borderWidth: RING_WIDTH,
    borderRadius: RING_RADIUS,
  },
});

AppRegistry.registerComponent('main', () => App);
