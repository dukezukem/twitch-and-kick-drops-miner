import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CONFIG_DIR = process.env.TWITCH_DROPS_CONFIG_DIR || path.join(os.homedir(), '.config', 'twitch-drops');

const PLATFORMS = {
  twitch: {
    label: 'Twitch',
    file: 'streams.json',
    url: 'https://www.twitch.tv/',
    strip: /^https?:\/\/(www\.)?twitch\.tv\//i,
    pattern: /^[A-Za-z0-9_]{2,25}$/,
    hint: 'Use letters, numbers, and underscores only.',
  },
  kick: {
    label: 'Kick',
    file: 'kick-streams.json',
    url: 'https://kick.com/',
    strip: /^https?:\/\/(www\.)?kick\.com\//i,
    pattern: /^[A-Za-z0-9_][A-Za-z0-9_.-]{1,24}$/,
    hint: 'Use letters, numbers, underscores, periods, and hyphens only.',
  },
};

function platformConfig(platform) {
  const key = String(platform ?? 'twitch').toLowerCase();
  const cfg = PLATFORMS[key];
  if (!cfg) throw new Error(`Unknown platform "${platform}". Use twitch or kick.`);
  return { key, ...cfg };
}

/** File that stores the stream list for a platform. */
export function streamsFilePath(platform = 'twitch') {
  return path.join(CONFIG_DIR, platformConfig(platform).file);
}

/** Turn "https://www.twitch.tv/Foo/" or "@Foo" into "foo". Throws when it is not a channel name. */
export function normalizeLogin(input, platform = 'twitch') {
  const cfg = platformConfig(platform);
  let value = String(input ?? '').trim();
  value = value.replace(cfg.strip, '');
  value = value.replace(/^@/, '');
  value = value.split(/[/?#]/)[0].trim();
  if (!cfg.pattern.test(value)) {
    throw new Error(
      `"${String(input ?? '').trim()}" is not a ${cfg.label} channel name. ${cfg.hint}`,
    );
  }
  return value.toLowerCase();
}

/** Web link for a channel on a platform. */
export function channelLink(login, platform = 'twitch') {
  return `${platformConfig(platform).url}${encodeURIComponent(login)}`;
}

/** Read the saved stream list. Returns an array of lowercase channel names. */
export function loadStreams(platform = 'twitch') {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(streamsFilePath(platform), 'utf8'));
  } catch {
    return [];
  }
  const raw = Array.isArray(data) ? data : data?.streams;
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    try {
      const login = normalizeLogin(item, platform);
      if (!out.includes(login)) out.push(login);
    } catch {
      // skip invalid entries
    }
  }
  return out;
}

export function saveStreams(list, platform = 'twitch') {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(streamsFilePath(platform), JSON.stringify(list, null, 2), { mode: 0o600 });
}

/** Add a channel to the stream list. Returns {streams, login, added}. */
export function addStream(input, platform = 'twitch') {
  const login = normalizeLogin(input, platform);
  const list = loadStreams(platform);
  if (list.includes(login)) return { streams: list, login, added: false };
  list.push(login);
  saveStreams(list, platform);
  return { streams: list, login, added: true };
}

/** Remove a channel from the stream list. Returns {streams, login, removed}. */
export function removeStream(input, platform = 'twitch') {
  const login = normalizeLogin(input, platform);
  const list = loadStreams(platform);
  const next = list.filter((item) => item !== login);
  if (next.length === list.length) return { streams: list, login, removed: false };
  saveStreams(next, platform);
  return { streams: next, login, removed: true };
}
