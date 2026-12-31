import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeLogin, loadStreams, removeStream } from './streams.js';
import { WEB_USER_AGENT } from './constants.js';

/** Facepunch Rust drops pages. Both list the current drop round and its drops. */
export const FACEPUNCH_URL = 'https://twitch.facepunch.com/';
export const KICK_FACEPUNCH_URL = 'https://kick.facepunch.com/';
export const FACEPUNCH_CHECK_INTERVAL_MS = 10 * 60_000;

const PAGES = {
  twitch: {
    label: 'Twitch',
    host: 'twitch.facepunch.com',
    url: FACEPUNCH_URL,
    stateFile: 'facepunch.json',
    links: /twitch\.tv\/([A-Za-z0-9_]{2,25})/i,
  },
  kick: {
    label: 'Kick',
    host: 'kick.facepunch.com',
    url: KICK_FACEPUNCH_URL,
    stateFile: 'kick-facepunch.json',
    links: /kick\.com\/([A-Za-z0-9_.-]{2,25})/i,
  },
};

// Kick links to site pages that are not channels.
const KICK_RESERVED = new Set([
  'category',
  'categories',
  'drops',
  'inventory',
  'videos',
  'clips',
  'search',
  'following',
  'browse',
  'settings',
]);

function pageConfig(platform) {
  const key = String(platform ?? 'twitch').toLowerCase();
  const cfg = PAGES[key];
  if (!cfg) throw new Error(`Unknown platform "${platform}". Use twitch or kick.`);
  return { key, ...cfg };
}

function configDir() {
  return process.env.TWITCH_DROPS_CONFIG_DIR || path.join(os.homedir(), '.config', 'twitch-drops');
}

/** File that stores the last drop round seen on a Facepunch drops page. */
export function facepunchStatePath(platform = 'twitch') {
  return path.join(configDir(), pageConfig(platform).stateFile);
}

function decodeEntities(text) {
  return String(text)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function stripTags(text) {
  return decodeEntities(String(text).replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

/** Turn "1 Hour 30 Minutes" into 90. */
export function parseWatchTime(text) {
  let minutes = 0;
  const re = /(\d+(?:\.\d+)?)\s*(days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)/gi;
  let m;
  while ((m = re.exec(String(text ?? '')))) {
    const value = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (unit.startsWith('day')) minutes += value * 1440;
    else if (unit.startsWith('h')) minutes += value * 60;
    else if (unit.startsWith('m')) minutes += value;
    else minutes += value / 60;
  }
  return Math.round(minutes);
}

function toMs(value) {
  const n = Number(value);
  return n < 1e12 ? n * 1000 : n;
}

function toIso(ms) {
  if (!ms || !Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function toLogin(value, platform) {
  try {
    return normalizeLogin(value, platform);
  } catch {
    return null;
  }
}

function loginFromHref(href, cfg) {
  const m = String(href).match(cfg.links);
  if (!m) return null;
  const login = toLogin(m[1], cfg.key);
  if (login && cfg.key === 'kick' && KICK_RESERVED.has(login)) return null;
  return login;
}

function sliceSection(html, marker, endMarkers) {
  const start = html.indexOf(marker);
  if (start < 0) return '';
  let end = html.length;
  for (const endMarker of endMarkers) {
    const i = html.indexOf(endMarker, start + marker.length);
    if (i >= 0 && i < end) end = i;
  }
  return html.slice(start, end);
}

function extractDropBoxes(section) {
  const starts = [];
  const re = /<(?:a|div)\b[^>]*class="(?:[^"]*\s)?drop-box(?:\s[^"]*)?"[^>]*>/g;
  let m;
  while ((m = re.exec(section))) starts.push(m.index);
  const chunks = [];
  for (let i = 0; i < starts.length; i++) {
    chunks.push(section.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : section.length));
  }
  return chunks;
}

function parseDropBox(chunk, cfg) {
  const nameMatch = chunk.match(/<span class="drop-type">([\s\S]*?)<\/span>/);
  if (!nameMatch) return null;
  const name = stripTags(nameMatch[1]);
  const timeMatch = chunk.match(/<div class="drop-time">[\s\S]*?<span>([\s\S]*?)<\/span>/);
  const minutes = parseWatchTime(timeMatch ? stripTags(timeMatch[1]) : '');
  const itemMatch = chunk.match(/data-itemid="(\d+)"/);

  let streamer = null;
  const anchor = chunk.match(/<a\b[^>]*class="streamer-info"[^>]*>/);
  if (anchor) {
    const href = anchor[0].match(/href="([^"]+)"/);
    if (href) streamer = loginFromHref(href[1], cfg);
  }
  if (!streamer) {
    const nameSpan = chunk.match(/<span class="streamer-name">([\s\S]*?)<\/span>/);
    if (nameSpan) streamer = toLogin(stripTags(nameSpan[1]), cfg.key);
  }

  return { name, minutes, itemId: itemMatch ? itemMatch[1] : null, streamer };
}

/** Read the current Rust drop round from the Facepunch drops page HTML. */
export function parseFacepunch(html, { platform = 'twitch' } = {}) {
  const cfg = pageConfig(platform);
  const page = String(html ?? '');

  const titleMatch = page.match(/<h2 class="event-title">([\s\S]*?)<\/h2>/);
  const title = titleMatch ? stripTags(titleMatch[1]) : null;
  const subtitleMatch = page.match(/<span class="event-subtitle">([\s\S]*?)<\/span>/);
  const subtitle = subtitleMatch ? stripTags(subtitleMatch[1]) : null;

  let round = null;
  for (const m of page.matchAll(/<span class="event-round">([\s\S]*?)<\/span>/g)) {
    const text = stripTags(m[1]);
    if (/^\d+$/.test(text)) {
      round = Number(text);
      break;
    }
  }

  let startsAtMs = null;
  let endsAtMs = null;
  const countdown = page.match(/setupCountdown\('\.campaign-0',\s*(\d{10,13}),\s*(\d{10,13})\)/);
  if (countdown) {
    startsAtMs = toMs(countdown[1]);
    endsAtMs = toMs(countdown[2]);
  }
  if (!startsAtMs || !endsAtMs) {
    const dates = [...page.matchAll(/data-date-id="[^"]*-(\d{10,13})"/g)].map((m) => toMs(m[1]));
    if (dates.length >= 2) {
      startsAtMs = dates[0];
      endsAtMs = dates[1];
    }
  }

  const generalSection = sliceSection(page, 'class="drops-container general-drops-grid"', [
    '<div class="section',
    '</section>',
  ]);
  const streamerSection = sliceSection(page, 'class="section drops streamer-drops', [
    '<div class="section drops',
    '<div class="section is-large',
    '</section>',
  ]);

  const generalDrops = [];
  for (const chunk of extractDropBoxes(generalSection)) {
    const drop = parseDropBox(chunk, cfg);
    if (drop) generalDrops.push({ ...drop, streamer: null });
  }

  const streamerDrops = [];
  const streamers = [];
  const addStreamer = (login) => {
    if (login && !streamers.includes(login)) streamers.push(login);
  };

  for (const chunk of extractDropBoxes(streamerSection)) {
    const drop = parseDropBox(chunk, cfg);
    if (!drop) continue;
    streamerDrops.push(drop);
    addStreamer(drop.streamer);
  }

  // Team drops list their streamers as <span class="username"> in tag links.
  for (const m of page.matchAll(/<span class="username">([\s\S]*?)<\/span>/g)) {
    addStreamer(toLogin(stripTags(m[1]), cfg.key));
  }

  const seen = new Set();
  const drops = [];
  for (const drop of [...generalDrops, ...streamerDrops]) {
    const key = drop.itemId ?? `${drop.name}|${drop.streamer ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    drops.push(drop);
  }

  const now = Date.now();
  let status = 'unknown';
  if (startsAtMs && endsAtMs) {
    if (now < startsAtMs) status = 'upcoming';
    else if (now < endsAtMs) status = 'active';
    else status = 'ended';
  } else if (page.includes('status-badge is-live')) {
    status = 'active';
  }

  return {
    platform: cfg.key,
    url: cfg.url,
    round,
    title,
    subtitle,
    startsAt: toIso(startsAtMs),
    endsAt: toIso(endsAtMs),
    status,
    drops,
    generalDrops,
    streamerDrops,
    streamers,
  };
}

/** Download and parse a Facepunch drops page. */
export async function fetchFacepunch({ fetchImpl = fetch, url, platform = 'twitch' } = {}) {
  const cfg = pageConfig(platform);
  const res = await fetchImpl(url ?? cfg.url, {
    headers: { 'User-Agent': WEB_USER_AGENT, Accept: 'text/html' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`${cfg.host} returned HTTP ${res.status}.`);
  return parseFacepunch(await res.text(), { platform: cfg.key });
}

/** Last saved check result (round, drops, time), or null. */
export function loadFacepunchState(platform = 'twitch') {
  try {
    const data = JSON.parse(fs.readFileSync(facepunchStatePath(platform), 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

export function saveFacepunchState(state, platform = 'twitch') {
  const cfg = pageConfig(platform);
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(facepunchStatePath(cfg.key), JSON.stringify({ platform: cfg.key, ...state }, null, 2), {
    mode: 0o600,
  });
}

function roundKey(info) {
  return `${info.round ?? ''}|${info.title ?? ''}|${info.startsAt ?? ''}`;
}

function normName(name) {
  return String(name ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function nameSet(names) {
  const set = new Set();
  for (const name of names ?? []) {
    const value = normName(name);
    if (value) set.add(value);
  }
  return set;
}

function loadAutoStreamers(state) {
  return Array.isArray(state?.autoStreamers) ? state.autoStreamers.filter((v) => typeof v === 'string') : [];
}

/** Remember that these streamer channels were added to the list from the current round. */
export function markAutoStreamers(platform, logins) {
  const cfg = pageConfig(platform);
  const state = loadFacepunchState(cfg.key);
  if (!state) return 0;
  const list = new Set(loadStreams(cfg.key));
  const current = new Set(Array.isArray(state.streamers) ? state.streamers : []);
  const auto = new Set(loadAutoStreamers(state));
  for (const login of logins ?? []) {
    try {
      const value = normalizeLogin(login, cfg.key);
      if (list.has(value) && current.has(value)) auto.add(value);
    } catch {
      // skip invalid entries
    }
  }
  const next = [...auto].filter((login) => list.has(login) && current.has(login));
  saveFacepunchState({ ...state, autoStreamers: next, platform: cfg.key }, cfg.key);
  return next.length;
}

/**
 * Remove streamer channels whose streamer-specific drops are all claimed.
 * `knownNames` are all drop names of the loaded campaigns and `remainingNames`
 * are the names of drops that are not claimed yet. A channel is removed only
 * when at least one of its page drops matches a known Twitch drop.
 */
export function cleanupClaimedStreamerDrops(platform, { knownNames, remainingNames } = {}) {
  const cfg = pageConfig(platform);
  const state = loadFacepunchState(cfg.key);
  if (!state) return [];
  const known = nameSet(knownNames);
  const remaining = nameSet(remainingNames);
  const auto = loadAutoStreamers(state);
  if (auto.length === 0) return [];
  const streamerDrops = Array.isArray(state.streamerDrops) ? state.streamerDrops : [];
  const list = new Set(loadStreams(cfg.key));
  const removed = [];
  for (const login of auto) {
    if (!list.has(login)) continue;
    const drops = streamerDrops.filter((drop) => drop.streamer === login && drop.name);
    if (drops.length === 0) continue;
    const names = drops.map((drop) => normName(drop.name));
    const matched = names.some((name) => known.has(name));
    const pending = names.some((name) => remaining.has(name));
    if (!matched || pending) continue;
    try {
      if (removeStream(login, cfg.key).removed) removed.push(login);
    } catch {
      // skip invalid entries
    }
  }
  if (removed.length > 0) {
    const nextAuto = auto.filter((login) => !removed.includes(login));
    saveFacepunchState({ ...state, autoStreamers: nextAuto, platform: cfg.key }, cfg.key);
  }
  return removed;
}

/**
 * Check a Facepunch drops page (twitch.facepunch.com or kick.facepunch.com).
 * Compares it with the last saved check and marks new rounds and new drops.
 * Returns the round data plus { isNew, isNewRound, newDrops, firstCheck, checkedAt }.
 */
export async function checkFacepunch({ save = true, fetchImpl, platform = 'twitch' } = {}) {
  const cfg = pageConfig(platform);
  const info = await fetchFacepunch({ fetchImpl, platform: cfg.key });
  const previous = loadFacepunchState(cfg.key);
  const key = roundKey(info);
  const isNewRound = Boolean(previous && previous.key !== key);
  const sameRound = Boolean(previous && previous.key === key);
  const previousIds = new Set((previous?.drops ?? []).map((d) => String(d.itemId ?? d.name)));
  const newDrops = sameRound
    ? info.drops.filter((d) => !previousIds.has(String(d.itemId ?? d.name)))
    : [];
  const checkedAt = new Date().toISOString();

  // Auto-added streamer channels leave the list when their round is over,
  // replaced, or the streamer is no longer part of the current round.
  const removedStreamers = [];
  const currentStreamers = new Set(info.streamers);
  const ended = info.status === 'ended';
  for (const login of loadAutoStreamers(previous)) {
    if (ended || !currentStreamers.has(login)) {
      try {
        if (removeStream(login, cfg.key).removed) removedStreamers.push(login);
      } catch {
        // skip invalid entries
      }
    }
  }
  const list = new Set(loadStreams(cfg.key));
  const autoStreamers = loadAutoStreamers(previous).filter(
    (login) => !ended && currentStreamers.has(login) && list.has(login),
  );

  if (save) {
    saveFacepunchState(
      {
        key,
        round: info.round,
        title: info.title,
        startsAt: info.startsAt,
        endsAt: info.endsAt,
        drops: info.drops.map((d) => ({ itemId: d.itemId, name: d.name, streamer: d.streamer })),
        streamerDrops: info.streamerDrops.map((d) => ({ itemId: d.itemId, name: d.name, streamer: d.streamer })),
        streamers: info.streamers,
        autoStreamers,
        checkedAt,
      },
      cfg.key,
    );
  }

  return {
    ...info,
    isNew: isNewRound || newDrops.length > 0,
    isNewRound,
    newDrops,
    firstCheck: !previous,
    removedStreamers,
    checkedAt,
  };
}
