const fs = require('fs');

const PLEX_URL   = process.env.PLEX_URL;
const PLEX_TOKEN = process.env.PLEX_TOKEN;
const TMDB_API_KEY = process.env.TMDB_API_KEY;

if (!PLEX_URL || !PLEX_TOKEN) {
  console.error('Missing PLEX_URL or PLEX_TOKEN environment variables.');
  process.exit(1);
}

// ── Config ───────────────────────────────────────────────────────────────────
const config = {
  ownerName:          process.env.OWNER_NAME           || 'My',
  showsTabLabel:      process.env.SHOWS_TAB_LABEL      || 'TV Shows',
  showsSectionLabel:  process.env.SHOWS_SECTION_LABEL  || 'TV Shows',
  moviesTabLabel:     process.env.MOVIES_TAB_LABEL     || 'Movies',
  moviesSectionLabel: process.env.MOVIES_SECTION_LABEL || 'Cinema',
  defaultTheme:       process.env.DEFAULT_THEME        || 'system',
};
fs.writeFileSync('config.json', JSON.stringify(config, null, 2));
console.log('config.json written:', config);

// ── Plex helpers ─────────────────────────────────────────────────────────────
async function plexGet(p) {
  const sep = p.includes('?') ? '&' : '?';
  const url = `${PLEX_URL}${p}${sep}X-Plex-Token=${PLEX_TOKEN}&X-Plex-Container-Start=0&X-Plex-Container-Size=5000`;
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Plex returned HTTP ${res.status} for ${p}`);
  return res.json();
}

// Defaults to a 2:3 poster. Episode thumbnails pass a landscape size and a filename prefix.
async function downloadPoster(thumb, ratingKey, { width = 600, height = 900, prefix = '' } = {}) {
  if (!thumb) return null;
  const sep = thumb.includes('?') ? '&' : '?';
  const innerUrl = encodeURIComponent(`${PLEX_URL}${thumb}?X-Plex-Token=${PLEX_TOKEN}`);
  const url = `${PLEX_URL}/photo/:/transcode?url=${innerUrl}&width=${width}&height=${height}&minSize=1&upscale=1&X-Plex-Token=${PLEX_TOKEN}`;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const buffer = await res.arrayBuffer();
    fs.mkdirSync('posters', { recursive: true });
    const filename = `posters/${prefix}${ratingKey}.jpg`;
    fs.writeFileSync(filename, Buffer.from(buffer));
    return filename;
  } catch (e) {
    console.warn(`Failed to download poster for ${ratingKey}:`, e.message);
    return null;
  }
}

// Extract IMDb ID from either the new Guid array or legacy guid string
function extractImdbId(item) {
  if (Array.isArray(item.Guid)) {
    const g = item.Guid.find(g => g.id?.startsWith('imdb://'));
    if (g) return g.id.replace('imdb://', '');
  }
  if (item.guid) {
    const m = item.guid.match(/imdb:\/\/(tt\d+)/);
    if (m) return m[1];
  }
  return null;
}

// Extract TMDB ID from Plex's Guid array
function extractTmdbId(item) {
  if (Array.isArray(item.Guid)) {
    const g = item.Guid.find(g => g.id?.startsWith('tmdb://'));
    if (g) return g.id.replace('tmdb://', '');
  }
  return null;
}

// Normalize a provider name to a canonical key for deduplication.
// Strips all known suffixes, ad tiers, channel variants, and normalises + → plus.
function normalizeProviderName(name) {
  return name
    .toLowerCase()
    .replace(/\+/g, 'plus')                    // "Paramount+" → "paramountplus"
    .replace(/\s*\([^)]*\)/g, '')              // remove anything in parentheses
    .replace(/\bstandard\b/gi, '')             // "Netflix Standard with Ads"
    .replace(/\b(?:free\s+with\s+ads|with\s+ads)\b/gi, '')
    .replace(/\bno\s+ads\b/gi, '')
    .replace(/\bad[-\s]?free\b/gi, '')
    .replace(/\bbasic\b/gi, '')
    .replace(/\bessentials?\b/gi, '')
    .replace(/\bpremium\b/gi, '')
    .replace(/\bamazon\s+channel\b/gi, '')
    .replace(/\bamazon\b/gi, '')
    .replace(/\bapple\s+tv\s+channel\b/gi, '')
    .replace(/\bapple\s+tv\b/gi, '')
    .replace(/\broku\s+premium\s+channel\b/gi, '')
    .replace(/\broku\b/gi, '')
    .replace(/\bfubo\s+channel\b/gi, '')
    .replace(/\bchannel\b/gi, '')
    .replace(/\s+/g, '')                        // collapse all remaining whitespace
    .trim();
}

async function getWatchProviders(tmdbId, imdbId, type, title) {
  if (!TMDB_API_KEY) {
    console.log(`[${title}] ⚠️ TMDB_API_KEY is missing from environment!`);
    return null;
  }
  if (!tmdbId && !imdbId) return null;

  try {
    const tmdbType = type === 'movie' ? 'movie' : 'tv';
    let finalTmdbId = tmdbId;

    // Fall back to looking up by IMDb ID if we have no TMDB ID
    if (!finalTmdbId && imdbId) {
      const findRes = await fetch(`https://api.themoviedb.org/3/find/${imdbId}?api_key=${TMDB_API_KEY}&external_source=imdb_id`);
      if (findRes.ok) {
        const findData = await findRes.json();
        const results = tmdbType === 'movie' ? findData.movie_results : findData.tv_results;
        if (results?.length > 0) finalTmdbId = results[0].id;
      }
    }

    if (!finalTmdbId) return null;

    const provRes = await fetch(`https://api.themoviedb.org/3/${tmdbType}/${finalTmdbId}/watch/providers?api_key=${TMDB_API_KEY}`);
    if (!provRes.ok) return null;

    const provData = await provRes.json();
    const usData   = provData.results?.US;
    if (!usData) return null;

    // Combine flatrate, free, and ad-supported streams
        const streams = [
      ...(usData.flatrate || []),
      ...(usData.free     || []),
      ...(usData.ads      || []),
    ];

    // Group by normalized key, keeping the shortest original name per group.
    // Shortest wins because "Netflix" (7) beats "Netflix Standard with Ads" (26),
    // "Plex" (4) beats "Plex Channel" (12), etc.
    const seen = new Map();
    for (const s of streams) {
      const key = normalizeProviderName(s.provider_name);
      if (!seen.has(key)) {
        seen.set(key, { name: s.provider_name, logo: s.logo_path });
      } else if (s.provider_name.length < seen.get(key).name.length) {
        seen.set(key, { name: s.provider_name, logo: s.logo_path });
      }
    }

    const uniqueProviders = Array.from(seen.values()).map(p => ({
      name: p.name,
      logo: `https://image.tmdb.org/t/p/original${p.logo}`,
    }));

    return uniqueProviders.length > 0
      ? { link: usData.link, providers: uniqueProviders }
      : null;

  } catch (e) {
    console.log(`[${title}] ⚠️ Failed to fetch TMDB providers: ${e.message}`);
    return null;
  }
}

// ── Episodes ─────────────────────────────────────────────────────────────────
const episodes      = [];
const showInfoCache = new Map();

// Fetch every item at a path by paging through the results.
// A library can hold more episodes than a single request returns.
async function plexGetAll(p, pageSize = 1000) {
  const all = [];
  for (let start = 0; ; start += pageSize) {
    const sep = p.includes('?') ? '&' : '?';
    const url = `${PLEX_URL}${p}${sep}X-Plex-Token=${PLEX_TOKEN}&X-Plex-Container-Start=${start}&X-Plex-Container-Size=${pageSize}`;
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`Plex returned HTTP ${res.status} for ${p}`);
    const mc    = (await res.json()).MediaContainer || {};
    const batch = mc.Metadata || [];
    all.push(...batch);
    const done = mc.totalSize != null ? all.length >= mc.totalSize : batch.length < pageSize;
    if (!batch.length || done) break;
  }
  return all;
}

// Episodes don't carry their own poster, genres, or streaming data, so these come from the parent show.
async function getShowInfo(showKey) {
  const empty = { poster: null, genres: [], whereToWatch: null };
  if (showKey == null) return empty;
  const key = String(showKey);
  if (showInfoCache.has(key)) return showInfoCache.get(key);

  let info = empty;
  try {
    const data = await plexGet(`/library/metadata/${key}`);
    const show = data.MediaContainer?.Metadata?.[0];
    if (show) {
      info = {
        poster:       await downloadPoster(show.thumb, key),
        genres:       (show.Genre || []).map(g => g.tag).slice(0, 5),
        whereToWatch: await getWatchProviders(extractTmdbId(show), extractImdbId(show), 'show', show.title),
      };
    }
  } catch (e) {
    console.warn(`Could not load show info for ${key}:`, e.message);
  }
  showInfoCache.set(key, info);
  return info;
}

// ── Plex account ratings (titles outside the server library) ─────────────────
// A rating given to a title that isn't on the server is stored on the Plex account, not
// on the server. It is read from the account's activity feed (the API behind app.plex.tv,
// which is undocumented) and enriched with Plex Discover metadata, with TMDB as a fallback.
// If any part of this fails, the run still succeeds and the previous run's entries are kept.
const COMMUNITY_URL = 'https://community.plex.tv/api';
const DISCOVER_URL  = 'https://discover.provider.plex.tv';
const PLEXTV_URL    = 'https://plex.tv';
const CLOUD_HEADERS = {
  Accept:                     'application/json',
  'X-Plex-Token':             PLEX_TOKEN,
  'X-Plex-Client-Identifier': 'plex-ratings-site',
  'X-Plex-Product':           'Plex Web',
  'X-Plex-Version':           '4.163.0',
  'X-Plex-Platform':          'Chrome',
};

// Only the fields this script uses, all taken from the query app.plex.tv sends.
const ACTIVITY_QUERY = `
  query GetActivityFeed($first: PaginationInt!, $after: String, $types: [ActivityType!]!, $includeDescendants: Boolean = false) {
    activityFeed(first: $first, after: $after, types: $types, includeDescendants: $includeDescendants) {
      nodes {
        __typename
        date
        id
        metadataItem {
          id
          title
          key
          type
          index
          year
          originallyAvailableAt
          images { coverArt coverPoster thumbnail }
          parent { index title key type }
          grandparent { title key type images { coverPoster thumbnail } }
        }
        userV2 { id username friendStatus }
        ... on ActivityRating { rating }
        ... on ActivityWatchRating { rating }
        ... on ActivityReview { reviewRating: rating }
        ... on ActivityWatchReview { reviewRating: rating }
      }
      pageInfo { endCursor hasNextPage }
    }
  }`;

// Request filters tried in order; the second is the fallback if the first is rejected.
const ACTIVITY_TYPE_SETS = [
  ['RATING', 'WATCH_RATING', 'REVIEW', 'WATCH_REVIEW'],
  ['RATING', 'WATCH_RATING'],
];

async function cloudFetch(url, opts = {}, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, opts);
      if (res.status !== 429 && res.status < 500) return res;
      lastErr = new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    } catch (e) { lastErr = e; }
    if (i < tries - 1) await new Promise(r => setTimeout(r, 1000 * (i + 1)));
  }
  throw lastErr;
}

async function fetchActivityPage(variables) {
  const res  = await cloudFetch(COMMUNITY_URL, {
    method:  'POST',
    headers: { ...CLOUD_HEADERS, 'Content-Type': 'application/json' },
    body:    JSON.stringify({ operationName: 'GetActivityFeed', query: ACTIVITY_QUERY, variables }),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); }
  catch { throw new Error(`community.plex.tv returned HTTP ${res.status}: ${text.slice(0, 200)}`); }

  if (res.status === 401 || res.status === 403)
    throw new Error(`community.plex.tv rejected the token (HTTP ${res.status}). PLEX_TOKEN must be an account token.`);

  if (body.data?.activityFeed) {
    if (body.errors?.length) console.warn(`  Activity feed returned warnings: ${body.errors.map(e => e.message).join('; ').slice(0, 300)}`);
    return body.data.activityFeed;
  }
  if (body.errors?.length) {
    const err = new Error(`community.plex.tv: ${body.errors.map(e => e.message).join('; ').slice(0, 300)}`);
    err.graphql = true;
    throw err;
  }
  throw new Error(`community.plex.tv returned HTTP ${res.status} with no data`);
}

// Every rating-type activity in the feed, newest first. The feed includes friends' activity too.
async function fetchRatingActivities() {
  let lastErr;
  for (const types of ACTIVITY_TYPE_SETS) {
    try {
      const nodes = [];
      let after = null;
      for (let page = 0; page < 500; page++) {
        const feed = await fetchActivityPage({ first: 24, after, types, includeDescendants: true });
        nodes.push(...(feed.nodes || []));
        const { hasNextPage, endCursor } = feed.pageInfo || {};
        if (!hasNextPage || !endCursor || endCursor === after) break;
        after = endCursor;
      }
      return nodes;
    } catch (e) {
      if (!e.graphql) throw e;   // network or auth problems won't be fixed by a different filter
      lastErr = e;
      console.warn(`  Activity feed rejected the filter [${types.join(', ')}]: ${e.message}`);
    }
  }
  throw lastErr;
}

// The account's id, used to keep only your own activity out of the feed.
async function getAccountIdentity() {
  try {
    const res = await cloudFetch(`${PLEXTV_URL}/api/v2/user`, { headers: CLOUD_HEADERS });
    if (res.ok) {
      const u = await res.json();
      return { uuid: u.uuid || null, username: u.username || null };
    }
    console.warn(`  plex.tv account lookup returned HTTP ${res.status}`);
  } catch (e) {
    console.warn(`  plex.tv account lookup failed: ${e.message}`);
  }
  return { uuid: null, username: null };
}

// ── Duplicate detection ──────────────────────────────────────────────────────
// A rating on the Plex account can be for a title the library already has, listed under a
// different name or numbering (another agent might call an episode S1E84 where the library
// has S4E18, or name a show "Hunter x Hunter (2011)"). Account entries are skipped when any
// check below matches. They run from most to least reliable, and a library entry is never
// changed or removed by any of them.

// Extra identifiers for library entries. Used only for matching, never written to data.json.
const libExtra = new WeakMap();

// IDs from other databases (IMDb, TMDB, TVDB). A title carries the same ID wherever it is listed,
// whatever it's called and however it's numbered.
function externalIds(...items) {
  const ids = new Set();
  for (const item of items)
    for (const g of item?.Guid || [])
      if (/^(imdb|tmdb|tvdb):\/\//i.test(g.id || '')) ids.add(g.id.toLowerCase());
  return ids;
}

const stripAccents = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '');
const normTitle = s =>
  stripAccents(s).toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '') || String(s || '').trim().toLowerCase();
const looseTitle = s => normTitle(String(s || '').replace(/\([^)]*\)/g, ' ')) || normTitle(s);   // drops "(2011)"
const sameTitle  = (a, b) => normTitle(a) === normTitle(b) || looseTitle(a) === looseTitle(b);
const likeTitle  = (a, b) => {   // same, or one contains the other ("Zom 100" / "Zom 100: Bucket List of the Dead")
  if (sameTitle(a, b)) return true;
  const x = looseTitle(a), y = looseTitle(b);
  return Math.min(x.length, y.length) >= 5 && (x.includes(y) || y.includes(x));
};
const yearsClose = (a, b) => !a || !b || Math.abs(a - b) <= 1;

const wordsOf = s => new Set(stripAccents(s).toLowerCase().match(/[a-z0-9]+/g) || []);
function wordOverlap(a, b) {
  const A = wordsOf(a), B = wordsOf(b);
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const w of A) if (B.has(w)) shared++;
  return (2 * shared) / (A.size + B.size);
}
const numbersIn = s => [...wordsOf(s)].filter(w => /^\d+$/.test(w)).sort().join(',');
const numbersConflict = (a, b) => { const x = numbersIn(a), y = numbersIn(b); return !!x && !!y && x !== y; };   // "Part 1" vs "Part 2"
const dayGap = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5;

// Looks up account ratings among what the server library already supplied.
function makeLibraryMatcher(shows, movies, episodes) {
  const lists = { movie: movies, show: shows, episode: episodes };
  const idsOf = new Map();   // library entry -> its IDs
  for (const list of Object.values(lists))
    for (const e of list) {
      const s = new Set(libExtra.get(e)?.ids || []);
      if (e.imdbId) s.add(`imdb://${e.imdbId}`.toLowerCase());
      idsOf.set(e, s);
    }
  const shares = (e, ids) => [...(ids || [])].some(id => idsOf.get(e).has(String(id).toLowerCase()));

  return {
    // Movie or show: c = { title, year, ids }. Returns { by, lib } or null.
    findTitle(kind, c) {
      for (const e of lists[kind]) if (shares(e, c.ids)) return { by: 'ID', lib: e };
      for (const e of lists[kind]) if (sameTitle(e.title, c.title) && yearsClose(e.year, c.year)) return { by: 'title', lib: e };
      return null;
    },
    // Episode: c = { showTitle, season, episode, title, year, airDate, ids }
    findEpisode(c) {
      const eps = lists.episode;
      for (const e of eps) if (shares(e, c.ids)) return { by: 'ID', lib: e };
      for (const e of eps)
        if (sameTitle(e.showTitle, c.showTitle) && e.season === c.season && e.episode === c.episode && yearsClose(e.year, c.year))
          return { by: 'season and episode number', lib: e };
      for (const e of eps)
        if (likeTitle(e.showTitle, c.showTitle) && sameTitle(e.title, c.title) && yearsClose(e.year, c.year))
          return { by: 'episode title', lib: e };
      for (const e of eps) {
        const air = libExtra.get(e)?.airDate;
        if (likeTitle(e.showTitle, c.showTitle) && air && c.airDate && dayGap(air, c.airDate) <= 1 &&
            wordOverlap(e.title, c.title) >= 0.6 && !numbersConflict(e.title, c.title))
          return { by: 'air date and similar title', lib: e };
      }
      return null;
    },
  };
}

// Metadata for a title that isn't in the library: Plex Discover first, TMDB if that fails.
const cloudMetaCache = new Map();

async function tmdbLookup(kind, title, year) {
  if (!TMDB_API_KEY) return null;
  try {
    const tmdbKind = kind === 'movie' ? 'movie' : 'tv';
    const yearKey  = tmdbKind === 'movie' ? 'year' : 'first_air_date_year';
    let hit = null;
    for (const withYear of year ? [true, false] : [false]) {
      const q = new URLSearchParams({ api_key: TMDB_API_KEY, query: title });
      if (withYear) q.set(yearKey, year);
      const res = await fetch(`https://api.themoviedb.org/3/search/${tmdbKind}?${q}`);
      if (res.ok) hit = (await res.json()).results?.[0] || null;
      if (hit) break;
    }
    if (!hit) return null;
    const res = await fetch(`https://api.themoviedb.org/3/${tmdbKind}/${hit.id}?api_key=${TMDB_API_KEY}&append_to_response=external_ids`);
    if (!res.ok) return null;
    const d = await res.json();
    return {
      summary:       d.overview || '',
      genres:        (d.genres || []).map(g => g.name).slice(0, 5),
      imdbId:        d.imdb_id || d.external_ids?.imdb_id || null,
      tmdbId:        String(hit.id),
      ids:           [d.imdb_id || d.external_ids?.imdb_id ? `imdb://${d.imdb_id || d.external_ids.imdb_id}` : null, `tmdb://${hit.id}`].filter(Boolean),
      contentRating: null,
      duration:      d.runtime ? d.runtime * 60000 : null,
      studio:        null,
    };
  } catch (e) {
    return null;
  }
}

async function getCloudMeta(kind, id, title, year) {
  if (cloudMetaCache.has(id)) return cloudMetaCache.get(id);
  let meta = null;
  try {
    const res = await cloudFetch(`${DISCOVER_URL}/library/metadata/${id}?includeGuids=1`, { headers: CLOUD_HEADERS });
    if (res.ok) {
      const m = (await res.json()).MediaContainer?.Metadata?.[0];
      if (m) meta = {
        summary:       m.summary || '',
        genres:        (m.Genre || []).map(g => g.tag).slice(0, 5),
        imdbId:        extractImdbId(m),
        tmdbId:        extractTmdbId(m),
        ids:           [...externalIds(m)],
        contentRating: m.contentRating || null,
        duration:      m.duration || null,
        studio:        m.studio || null,
      };
    }
  } catch (e) { /* falls through to TMDB */ }
  if (!meta && kind !== 'episode') meta = await tmdbLookup(kind, title, year);
  cloudMetaCache.set(id, meta);
  return meta;
}

// Saved at the same sizes the library posters get from Plex's transcoder (600x900, 640x360),
// so these load as fast as the others. Needs the optional "sharp" package; without it the
// images are saved exactly as downloaded, which works but can be several times larger.
let sharp = null;
try { sharp = require('sharp'); } catch (_) { console.warn('sharp is not installed: account-rated images will be saved at full size.'); }

const POSTER_SIZE = { tmdb: 'w500', width: 600, height: 900 };
const THUMB_SIZE  = { tmdb: 'w780', width: 640, height: 360 };

// Images come from public hosts. TMDB serves a size in the URL, which keeps those files small.
async function downloadRemoteImage(url, filename, { tmdb, width, height }) {
  if (!url) return null;
  const cached = fs.existsSync(filename) && fs.statSync(filename).size > 0;
  try {
    if (cached) {
      if (!sharp) return filename;   // already saved on an earlier run
      try {
        const m = await sharp(filename).metadata();
        if (m.format === 'jpeg' && m.width <= width) return filename;   // already at the right size
      } catch (_) { /* unreadable file: download it again */ }
    }
    const res = await fetch(url.replace('/t/p/original/', `/t/p/${tmdb}/`));
    if (!res.ok || !(res.headers.get('content-type') || '').startsWith('image/')) return cached ? filename : null;
    let buf = Buffer.from(await res.arrayBuffer());
    if (sharp) {
      buf = await sharp(buf)
        .resize({ width, height, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 82, mozjpeg: true })
        .toBuffer();
    }
    fs.mkdirSync('posters', { recursive: true });
    fs.writeFileSync(filename, buf);
    return filename;
  } catch (e) {
    console.warn(`Failed to download image ${url}:`, e.message);
    return cached ? filename : null;
  }
}

const idFromKey = key => (String(key || '').match(/\/library\/metadata\/([^/?]+)/) || [])[1] || null;
const yearOf    = mi  => mi.year || parseInt(mi.originallyAvailableAt, 10) || null;

// Adds the account's rated titles that aren't in the library to shows, movies and episodes.
async function addAccountRatings(shows, movies, episodes) {
  const lib   = makeLibraryMatcher(shows, movies, episodes);
  const found = { show: [], movie: [], episode: [] };
  const stats = { feed: 0, mine: 0, inLibrary: 0, skipped: 0 };
  const showCache = new Map();

  // Poster, genres and streaming data for the show an episode belongs to
  async function cloudShowInfo(showId, showTitle, posterUrl) {
    if (showCache.has(showId)) return showCache.get(showId);
    const meta = showId ? await getCloudMeta('show', showId, showTitle, null) : null;
    const info = {
      poster:       await downloadRemoteImage(posterUrl, `posters/cloud-${showId}.jpg`, POSTER_SIZE),
      genres:       meta?.genres || [],
      whereToWatch: await getWatchProviders(meta?.tmdbId, meta?.imdbId, 'show', showTitle),
    };
    showCache.set(showId, info);
    return info;
  }

  try {
    console.log('Reading ratings from the Plex account...');
    const me    = await getAccountIdentity();
    const nodes = await fetchRatingActivities();
    stats.feed  = nodes.length;

    const known  = me.uuid || me.username;
    const isMine = n => known
      ? (me.uuid && n.userV2?.id === me.uuid) || (me.username && n.userV2?.username?.toLowerCase() === me.username.toLowerCase())
      : n.userV2?.friendStatus == null;   // no account id available: friends are the only other people in the feed
    if (!known) console.warn('  Could not identify the account; treating entries without a friend status as yours.');

    // Newest rating per title
    const latest = new Map();
    for (const n of nodes) {
      const mi = n.metadataItem;
      const rating = parseFloat(n.rating ?? n.reviewRating);
      if (!mi || !isMine(n) || !Number.isFinite(rating)) continue;
      const prev = latest.get(mi.id);
      if (!prev || Date.parse(n.date) > Date.parse(prev.date)) latest.set(mi.id, { ...n, userRating: rating });
    }
    stats.mine = latest.size;

    for (const n of latest.values()) {
      const mi      = n.metadataItem;
      const ratedAt = Math.floor(Date.parse(n.date) / 1000) || null;
      try {
        if (mi.type === 'MOVIE' || mi.type === 'SHOW') {
          const kind = mi.type === 'MOVIE' ? 'movie' : 'show';
          const year = yearOf(mi);
          const byTitle = lib.findTitle(kind, { title: mi.title, year });
          if (byTitle) { stats.inLibrary++; console.log(`  Already in the library (${byTitle.by}): ${kind} "${mi.title}"`); continue; }

          const meta = await getCloudMeta(kind, mi.id, mi.title, year);
          const byId = lib.findTitle(kind, { title: mi.title, year, ids: meta?.ids });
          if (byId) { stats.inLibrary++; console.log(`  Already in the library (${byId.by}): ${kind} "${mi.title}"`); continue; }

          found[kind].push({
            ratingKey:     mi.id,
            title:         mi.title || 'Untitled',
            year,
            summary:       meta?.summary || '',
            userRating:    n.userRating,
            ratedAt,
            studio:        meta?.studio || null,
            contentRating: meta?.contentRating || null,
            duration:      meta?.duration || null,
            genres:        meta?.genres || [],
            imdbId:        meta?.imdbId || null,
            type:          kind,
            poster:        await downloadRemoteImage(mi.images?.coverPoster || mi.images?.thumbnail, `posters/cloud-${mi.id}.jpg`, POSTER_SIZE),
            whereToWatch:  await getWatchProviders(meta?.tmdbId, meta?.imdbId, kind, mi.title),
            source:        'plex-account',
          });
        } else if (mi.type === 'EPISODE') {
          const showTitle = mi.grandparent?.title || '';
          const season    = mi.parent?.index ?? null;
          const meta      = await getCloudMeta('episode', mi.id, mi.title, yearOf(mi));
          const dup = lib.findEpisode({
            showTitle, season, episode: mi.index ?? null, title: mi.title, year: yearOf(mi),
            airDate: mi.originallyAvailableAt || null, ids: meta?.ids,
          });
          if (dup) {
            stats.inLibrary++;
            console.log(`  Already in the library (${dup.by}): ${showTitle} S${season}E${mi.index} "${mi.title}" = library ${dup.lib.showTitle} S${dup.lib.season}E${dup.lib.episode}`);
            continue;
          }

          const showId = idFromKey(mi.grandparent?.key);
          const show   = await cloudShowInfo(showId, showTitle, mi.grandparent?.images?.coverPoster || mi.grandparent?.images?.thumbnail);
          found.episode.push({
            ratingKey:     mi.id,
            title:         mi.title || 'Untitled',
            showTitle,
            season,
            episode:       mi.index ?? null,
            year:          yearOf(mi),
            summary:       meta?.summary || '',
            userRating:    n.userRating,
            ratedAt,
            contentRating: meta?.contentRating || null,
            duration:      meta?.duration || null,
            genres:        show.genres,
            imdbId:        meta?.imdbId || null,
            type:          'episode',
            poster:        show.poster,
            thumb:         await downloadRemoteImage(mi.images?.thumbnail || mi.images?.coverPoster, `posters/ep-cloud-${mi.id}.jpg`, THUMB_SIZE),
            whereToWatch:  show.whereToWatch,
            source:        'plex-account',
          });
        } else {
          stats.skipped++;   // seasons and anything else the site has no place for
        }
      } catch (e) {
        console.warn(`  Skipped "${mi.title}": ${e.message}`);
      }
    }

    console.log(`  Feed: ${stats.feed} rating activities, ${stats.mine} titles rated by you. ` +
      `${found.movie.length} movies, ${found.show.length} shows, ${found.episode.length} episodes added; ` +
      `${stats.inLibrary} already in the library; ${stats.skipped} skipped (seasons etc.).`);
  } catch (e) {
    // Keep what the previous run found so these titles don't disappear on a bad run
    console.warn(`⚠️ Could not read ratings from the Plex account: ${e.message}`);
    let old = {};
    try { old = JSON.parse(fs.readFileSync('data.json', 'utf8')); } catch (_) { /* no previous data */ }
    const fromAccount = l => (l || []).filter(i => i.source === 'plex-account');
    const storedIds = i => (i.imdbId ? [`imdb://${i.imdbId}`] : []);
    found.movie   = fromAccount(old.movies).filter(i => !lib.findTitle('movie', { title: i.title, year: i.year, ids: storedIds(i) }));
    found.show    = fromAccount(old.shows).filter(i => !lib.findTitle('show',  { title: i.title, year: i.year, ids: storedIds(i) }));
    found.episode = fromAccount(old.episodes).filter(i => !lib.findEpisode({
      showTitle: i.showTitle, season: i.season, episode: i.episode, title: i.title, year: i.year, ids: storedIds(i),
    }));
    console.warn(`  Keeping ${found.movie.length} movies, ${found.show.length} shows and ${found.episode.length} episodes from the previous run.`);
  }

  movies.push(...found.movie);
  shows.push(...found.show);
  episodes.push(...found.episode);
}

// ── Poster cleanup ───────────────────────────────────────────────────────────
// Deletes image files in posters/ that no entry points to: titles that were un-rated or removed,
// and posters that came with a copy of someone else's repo (a fork starts with the source repo's).
function prunePosters(entries) {
  if (!entries.length || !fs.existsSync('posters')) return 0;   // never clean up after an empty run
  const used = new Set();
  for (const e of entries)
    for (const f of [e.poster, e.thumb]) if (f) used.add(String(f).replace(/^posters\//, ''));
  let removed = 0;
  for (const f of fs.readdirSync('posters')) {
    if (!/\.(jpe?g|png|webp)$/i.test(f) || used.has(f)) continue;
    try { fs.unlinkSync(`posters/${f}`); removed++; } catch (e) { console.warn(`Could not delete posters/${f}: ${e.message}`); }
  }
  return removed;
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  console.log('Connecting to Plex...');
  const libData  = await plexGet('/library/sections');
  const sections = libData.MediaContainer?.Directory || [];
  console.log(`Found ${sections.length} library sections.`);

  const shows  = [];
  const movies = [];

  for (const sec of sections) {
    if (sec.type !== 'show' && sec.type !== 'movie') continue;

    console.log(`Scanning section: ${sec.title} (${sec.type})`);

    // Fetch with Guid data included
    const data  = await plexGet(`/library/sections/${sec.key}/all?includeGuids=1`);
    const items = data.MediaContainer?.Metadata || [];
    const rated = items.filter(i => i.userRating != null && i.userRating !== '');
    console.log(`  ${rated.length} rated items found.`);

    for (const item of rated) {
      // Fetch detailed metadata for this specific item to bypass Plex's 2-genre summary limit
      let detailedItem = item;
      try {
        const detailData = await plexGet(`/library/metadata/${item.ratingKey}`);
        if (detailData.MediaContainer && detailData.MediaContainer.Metadata) {
          detailedItem = detailData.MediaContainer.Metadata[0];
        }
      } catch (e) {
        console.warn(`Could not fetch details for ${item.ratingKey}, using basic data.`);
      }

      const poster = await downloadPoster(detailedItem.thumb || item.thumb, item.ratingKey);
      
      // Grab all genres and cap at 5
      const allGenres = (detailedItem.Genre || []).map(g => g.tag);
      const imdbId = extractImdbId(detailedItem) || extractImdbId(item);

      // Grab TMDB ID and fetch Where to Watch data
      const tmdbId = extractTmdbId(detailedItem) || extractTmdbId(item);
      const watchData = await getWatchProviders(tmdbId, imdbId, item.type, detailedItem.title || item.title);

      const entry  = {
        ratingKey:  item.ratingKey,
        title:      detailedItem.title              || 'Untitled',
        year:       detailedItem.year               || null,
        summary:    detailedItem.summary            || '',
        userRating: parseFloat(item.userRating),
        ratedAt:    parseInt(item.lastRatedAt ?? detailedItem.lastRatedAt, 10) || null,
        studio:     detailedItem.studio             || null,
        contentRating: detailedItem.contentRating   || null,
        duration:   detailedItem.duration           || null,
        genres:     allGenres.slice(0, 5),
        imdbId:     extractImdbId(detailedItem),
        type:       item.type,
        poster,
        whereToWatch: watchData
      };
      libExtra.set(entry, { ids: externalIds(detailedItem, item) });
      if (sec.type === 'show')  shows.push(entry);
      else                      movies.push(entry);
    }

    // Individually rated episodes in TV libraries
    if (sec.type === 'show') {
      // Rated shows were just processed above, so reuse their poster, genres, and streaming data
      shows.forEach(s => showInfoCache.set(String(s.ratingKey),
        { poster: s.poster, genres: s.genres, whereToWatch: s.whereToWatch }));

      const allEps   = await plexGetAll(`/library/sections/${sec.key}/all?type=4`);
      const ratedEps = allEps.filter(e => e.userRating != null && e.userRating !== '');
      console.log(`  ${ratedEps.length} rated episodes found (of ${allEps.length}).`);

      for (const ep of ratedEps) {
        let detail = ep;
        try {
          const d = await plexGet(`/library/metadata/${ep.ratingKey}`);
          if (d.MediaContainer?.Metadata?.[0]) detail = d.MediaContainer.Metadata[0];
        } catch (e) {
          console.warn(`Could not fetch details for episode ${ep.ratingKey}, using basic data.`);
        }

        const show  = await getShowInfo(ep.grandparentRatingKey);
        const thumb = await downloadPoster(ep.thumb || detail.thumb, ep.ratingKey, { width: 640, height: 360, prefix: 'ep-' });

        const epEntry = {
          ratingKey:     ep.ratingKey,
          title:         detail.title            || 'Untitled',
          showTitle:     ep.grandparentTitle     || '',
          season:        ep.parentIndex          ?? null,
          episode:       ep.index                ?? null,
          year:          detail.year             || null,
          summary:       detail.summary          || '',
          userRating:    parseFloat(ep.userRating),
          contentRating: detail.contentRating    || null,
          duration:      detail.duration         || null,
          genres:        show.genres,
          imdbId:        extractImdbId(detail),
          type:          'episode',
          poster:        show.poster,
          thumb,
          whereToWatch:  show.whereToWatch
        };
        libExtra.set(epEntry, {
          ids:     externalIds(detail, ep),
          airDate: detail.originallyAvailableAt || ep.originallyAvailableAt || null,
        });
        episodes.push(epEntry);
      }
    }
  }

  // Titles rated on the Plex account that aren't in the server library
  await addAccountRatings(shows, movies, episodes);

  console.log(`lastRatedAt missing: ${shows.filter(s => !s.ratedAt).length}/${shows.length} shows, ${movies.filter(m => !m.ratedAt).length}/${movies.length} movies.`);

  const output = { shows, movies, episodes, updatedAt: new Date().toISOString() };
  fs.writeFileSync('data.json', JSON.stringify(output, null, 2));
  console.log(`Done. ${shows.length} shows, ${movies.length} movies, ${episodes.length} episodes written.`);

  const pruned = prunePosters([...shows, ...movies, ...episodes]);
  if (pruned) console.log(`Removed ${pruned} unused poster files.`);
}

main().catch(err => { console.error('Fatal error:', err); process.exit(1); });
