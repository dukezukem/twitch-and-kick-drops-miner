import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  deviceLogin,
  tokenLogin,
  validateToken,
  saveAuth,
  clearStoredAuth,
  loadStoredAuth,
  resolveAuth,
} from './auth.js';
import { GqlClient } from './gql.js';
import { Miner, fetchCampaigns, sortCampaigns } from './miner.js';
import { DEFAULT_WATCH_INTERVAL_MS } from './constants.js';
import { campaignUrl, gameUrl, DROPS_INVENTORY_URL } from './links.js';
import { loadStreams, addStream, removeStream } from './streams.js';
import { checkFacepunch, markAutoStreamers, FACEPUNCH_CHECK_INTERVAL_MS } from './facepunch.js';

/**
 * Read the web page. A standalone program has the page inside the binary.
 * A normal Node.js run reads the file next to this module.
 * @returns {Promise<string>}
 */
async function readPage() {
  try {
    const sea = await import('node:sea');
    if (sea.isSea()) return sea.getAsset('ui.html', 'utf8');
  } catch {
    // Not a standalone program. Read the file below.
  }
  const pageFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ui.html');
  return fs.readFileSync(pageFile, 'utf8');
}
const MAX_LOG_LINES = 300;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 65536) {
        reject(new Error('Request body too large.'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!data.trim()) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error('Invalid JSON body.'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function campaignToJson(campaign, now) {
  const drops = campaign.drops.map((drop) => ({
    id: drop.id,
    name: drop.benefits.map((b) => b.name).join(', ') || '(no reward)',
    currentMinutes: drop.currentMinutes,
    requiredMinutes: drop.requiredMinutes,
    isClaimed: drop.isClaimed,
    canClaim: drop.canClaim(now),
  }));
  return {
    id: campaign.id,
    name: campaign.name,
    game: campaign.game?.name ?? 'Unknown game',
    url: campaignUrl(campaign.id),
    gameUrl: gameUrl(campaign.game?.slug),
    status: campaign.status,
    active: campaign.isActive(now),
    upcoming: campaign.isUpcoming(now),
    endsInMs: campaign.endsAt - now,
    startsInMs: campaign.startsAt - now,
    eligible: campaign.eligible,
    claimedDrops: campaign.claimedDrops,
    totalDrops: campaign.totalDrops,
    ready: drops.filter((drop) => drop.canClaim).length,
    drops,
  };
}

function facepunchToJson(info, now = Date.now()) {
  if (!info) return null;
  return {
    platform: info.platform,
    url: info.url,
    round: info.round,
    title: info.title,
    subtitle: info.subtitle,
    startsAt: info.startsAt,
    endsAt: info.endsAt,
    status: info.status,
    endsInMs: info.endsAt ? Date.parse(info.endsAt) - now : null,
    startsInMs: info.startsAt ? Date.parse(info.startsAt) - now : null,
    isNew: info.isNew,
    isNewRound: info.isNewRound,
    newDrops: info.newDrops.map((drop) => drop.name),
    drops: info.drops,
    streamers: info.streamers,
    checkedAt: info.checkedAt,
  };
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // The user can open the URL by hand.
  }
}

/**
 * Start the local web interface: login, drops list, mining control and logs.
 * Binds to localhost by default. Returns {url, server, close}.
 */
export async function startUi({ port = 4173, host = '127.0.0.1', open = true } = {}) {
  const page = await readPage();

  const state = {
    auth: null,
    campaigns: [],
    channel: null,
    miner: null,
    device: { status: 'idle', userCode: null, verificationUri: null, error: null },
    deviceGen: 0,
    logs: [],
    logSeq: 0,
    facepunch: null,
    facepunchError: null,
    lastFacepunchAt: 0,
    kick: null,
    kickError: null,
    lastKickAt: 0,
  };

  function pushLog(level, message) {
    state.logSeq += 1;
    state.logs.push({
      seq: state.logSeq,
      time: new Date().toTimeString().slice(0, 8),
      level,
      message: String(message),
    });
    if (state.logs.length > MAX_LOG_LINES) state.logs.shift();
  }

  function effectiveClientId() {
    const stored = loadStoredAuth();
    // A saved client ID works for device login only when it came with a refresh token.
    return process.env.TWITCH_CLIENT_ID || (stored?.refreshToken ? stored.clientId : null);
  }

  async function refreshCampaigns() {
    const hadAuth = Boolean(state.auth);
    let auth;
    try {
      auth = await resolveAuth({ log: (message) => pushLog('info', message) });
    } catch (err) {
      if (hadAuth) pushLog('warn', err.message);
      state.auth = null;
      state.campaigns = [];
      return;
    }
    state.auth = auth;
    try {
      const gql = new GqlClient({ clientId: auth.clientId, token: auth.accessToken });
      const campaigns = await fetchCampaigns(gql, auth.userId);
      state.campaigns = sortCampaigns(campaigns).map((campaign) => campaignToJson(campaign, new Date()));
    } catch (err) {
      pushLog('warn', `Could not load drops: ${err.message}`);
    }
  }

  async function refreshFacepunch({ force = false, platform = 'twitch' } = {}) {
    const kick = platform === 'kick';
    const host = kick ? 'kick.facepunch.com' : 'twitch.facepunch.com';
    const now = Date.now();
    const lastAt = kick ? state.lastKickAt : state.lastFacepunchAt;
    if (!force && lastAt && now - lastAt < FACEPUNCH_CHECK_INTERVAL_MS) return;
    if (kick) state.lastKickAt = now;
    else state.lastFacepunchAt = now;
    try {
      const info = await checkFacepunch({ platform });
      const data = facepunchToJson(info);
      if (kick) {
        state.kick = data;
        state.kickError = null;
      } else {
        state.facepunch = data;
        state.facepunchError = null;
      }
      if (info.removedStreamers?.length) {
        if (!kick) state.miner?.setStreams(loadStreams('twitch'));
        pushLog(
          'info',
          `Removed finished streamer channel(s) from the ${kick ? 'Kick stream list' : 'stream list'}: ${info.removedStreamers.join(', ')}`,
        );
      }
      if (info.isNew) {
        const label = [info.title, info.round != null ? `(round ${info.round})` : ''].filter(Boolean).join(' ');
        pushLog(
          'info',
          `NEW Rust drops on ${host}: ${label || 'new drop round'}. ` +
            (kick
              ? 'Use the Kick tab to add streamer channels to your Kick stream list.'
              : 'Use the Rust drops news card to add streamer channels to your list.'),
        );
      }
    } catch (err) {
      const message = `Could not load ${host}: ${err.message}`;
      if (kick) state.kickError = message;
      else state.facepunchError = message;
      pushLog('debug', message);
    }
  }

  async function startDeviceLogin(clientId) {
    const gen = ++state.deviceGen;
    state.device = { status: 'pending', userCode: null, verificationUri: null, error: null };
    try {
      const auth = await deviceLogin({
        clientId,
        clientSecret: process.env.TWITCH_CLIENT_SECRET || null,
        log: () => {},
        onPrompt: (prompt) => {
          if (gen !== state.deviceGen) return;
          state.device.userCode = prompt.userCode;
          state.device.verificationUri = prompt.verificationUri;
        },
      });
      if (gen !== state.deviceGen) return;
      const info = await validateToken(auth.accessToken);
      const saved = {
        ...auth,
        userId: String(info.user_id),
        login: info.login,
      };
      if (!saved.clientId) saved.clientId = info.client_id;
      saveAuth(saved);
      if (gen !== state.deviceGen) return;
      state.device = { status: 'idle', userCode: null, verificationUri: null, error: null };
      state.auth = {
        accessToken: saved.accessToken,
        clientId: saved.clientId,
        userId: saved.userId,
        login: saved.login,
      };
      pushLog('info', `Logged in as ${saved.login} (Twitch ID ${saved.userId}).`);
      await refreshCampaigns();
    } catch (err) {
      if (gen !== state.deviceGen) return;
      state.device = { status: 'error', userCode: null, verificationUri: null, error: err.message };
      pushLog('error', `Login failed: ${err.message}`);
    }
  }

  function stopMiner() {
    const miner = state.miner;
    state.miner = null;
    state.channel = null;
    miner?.stop();
  }

  async function startMining(body) {
    if (state.miner) throw new Error('Mining is already running.');
    const auth = await resolveAuth({ log: (message) => pushLog('info', message) });
    state.auth = auth;
    const intervalSeconds =
      body.intervalSeconds === undefined
        ? DEFAULT_WATCH_INTERVAL_MS / 1000
        : Number(body.intervalSeconds);
    if (!Number.isFinite(intervalSeconds) || intervalSeconds < 5) {
      throw new Error('Interval must be a number of seconds, 5 or more.');
    }
    const priority = body.priority === 'lowest-remaining' ? 'lowest-remaining' : 'ending-soonest';
    const usePubSub = body.usePubSub !== false;

    const miner = new Miner({
      auth,
      watchIntervalMs: intervalSeconds * 1000,
      priority,
      usePubSub,
      streams: loadStreams(),
      facepunch: false,
      log: pushLog,
    });
    miner.on('campaigns', (list) => {
      state.campaigns = sortCampaigns(list).map((campaign) => campaignToJson(campaign, new Date()));
    });
    miner.on('watching', (channel) => {
      state.channel = channel;
    });

    state.miner = miner;
    state.channel = null;
    pushLog('info', `Logged in as ${auth.login} (Twitch ID ${auth.userId}).`);
    pushLog('info', 'Mining drops. Press Stop mining to end.');

    miner
      .start()
      .catch((err) => pushLog('error', err.message))
      .finally(() => {
        if (state.miner === miner) {
          state.miner = null;
          state.channel = null;
        }
      });
  }

  function status(after) {
    return {
      account: state.auth
        ? { login: state.auth.login, twitchId: state.auth.userId }
        : null,
      clientIdSet: Boolean(effectiveClientId()),
      inventoryUrl: DROPS_INVENTORY_URL,
      facepunch: state.facepunch,
      facepunchError: state.facepunchError,
      kick: state.kick,
      kickError: state.kickError,
      streams: loadStreams(),
      kickStreams: loadStreams('kick'),
      mining: Boolean(state.miner),
      channel: state.channel,
      device: state.device,
      campaigns: state.campaigns,
      log: {
        seq: state.logSeq,
        lines: state.logs.filter((line) => line.seq > after),
      },
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');

      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy':
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:",
        });
        res.end(page);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/status') {
        const after = Number(url.searchParams.get('after')) || 0;
        sendJson(res, 200, status(after));
        return;
      }

      if (req.method === 'POST') {
        const body = await readJsonBody(req);

        if (url.pathname === '/api/login/token') {
          let saved;
          try {
            saved = await tokenLogin(body.token);
          } catch (err) {
            throw new Error(`Token login failed: ${err.message}`);
          }
          state.deviceGen += 1;
          state.device = { status: 'idle', userCode: null, verificationUri: null, error: null };
          state.auth = {
            accessToken: saved.accessToken,
            clientId: saved.clientId,
            userId: saved.userId,
            login: saved.login,
          };
          pushLog('info', `Logged in as ${saved.login} (Twitch ID ${saved.userId}).`);
          await refreshCampaigns();
          sendJson(res, 200, { ok: true });
          return;
        }

        if (url.pathname === '/api/login/device') {
          const clientId = effectiveClientId();
          if (!clientId) {
            throw new Error(
              'Set TWITCH_CLIENT_ID to the Client ID of your own Public Twitch app, then restart the interface.',
            );
          }
          if (state.device.status !== 'pending') startDeviceLogin(clientId);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (url.pathname === '/api/logout') {
          stopMiner();
          state.deviceGen += 1;
          state.device = { status: 'idle', userCode: null, verificationUri: null, error: null };
          clearStoredAuth();
          state.auth = null;
          state.campaigns = [];
          pushLog('info', 'Logged out.');
          sendJson(res, 200, { ok: true });
          return;
        }

        if (url.pathname === '/api/refresh') {
          await refreshCampaigns();
          sendJson(res, 200, { ok: true });
          return;
        }

        if (url.pathname === '/api/streams/add') {
          const platform = body.platform === 'kick' ? 'kick' : 'twitch';
          const listName = platform === 'kick' ? 'Kick stream list' : 'stream list';
          const result = addStream(body.login, platform);
          if (!result.added) throw new Error(`${result.login} is already in the ${listName}.`);
          if (platform === 'twitch') state.miner?.setStreams(result.streams);
          pushLog('info', `Added ${platform === 'kick' ? 'Kick stream' : 'stream'}: ${result.login}`);
          sendJson(res, 200, { ok: true, platform, streams: result.streams, login: result.login });
          return;
        }

        if (url.pathname === '/api/streams/delete') {
          const platform = body.platform === 'kick' ? 'kick' : 'twitch';
          const listName = platform === 'kick' ? 'Kick stream list' : 'stream list';
          const result = removeStream(body.login, platform);
          if (!result.removed) throw new Error(`${result.login} is not in the ${listName}.`);
          if (platform === 'twitch') state.miner?.setStreams(result.streams);
          pushLog('info', `Deleted ${platform === 'kick' ? 'Kick stream' : 'stream'}: ${result.login}`);
          sendJson(res, 200, { ok: true, platform, streams: result.streams, login: result.login });
          return;
        }

        if (url.pathname === '/api/facepunch/check') {
          const platform = body.platform === 'kick' ? 'kick' : 'twitch';
          await refreshFacepunch({ force: true, platform });
          sendJson(res, 200, {
            ok: true,
            platform,
            facepunch: platform === 'kick' ? state.kick : state.facepunch,
          });
          return;
        }

        if (url.pathname === '/api/facepunch/add-streamers') {
          const platform = body.platform === 'kick' ? 'kick' : 'twitch';
          const host = platform === 'kick' ? 'kick.facepunch.com' : 'twitch.facepunch.com';
          if (!(platform === 'kick' ? state.kick : state.facepunch)) {
            await refreshFacepunch({ force: true, platform });
          }
          const streamers = (platform === 'kick' ? state.kick : state.facepunch)?.streamers ?? [];
          const added = [];
          for (const login of streamers) {
            try {
              if (addStream(login, platform).added) added.push(login);
            } catch {
              // skip invalid entries
            }
          }
          if (added.length > 0) markAutoStreamers(platform, added);
          const streams = loadStreams(platform);
          if (platform === 'twitch') state.miner?.setStreams(streams);
          pushLog(
            'info',
            added.length > 0
              ? `Added ${added.length} streamer channel(s) from ${host}: ${added.join(', ')}`
              : `All streamer channels from ${host} are already in the ${platform === 'kick' ? 'Kick stream list' : 'stream list'}.`,
          );
          sendJson(res, 200, { ok: true, platform, streams, added });
          return;
        }

        if (url.pathname === '/api/mine/start') {
          await startMining(body);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (url.pathname === '/api/mine/stop') {
          if (state.miner) pushLog('info', 'Stopping...');
          stopMiner();
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      sendJson(res, 404, { error: 'Not found.' });
    } catch (err) {
      sendJson(res, 400, { error: err.message });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        reject(new Error(`Port ${port} is already in use. Use --port=<number> to pick another port.`));
      } else {
        reject(err);
      }
    });
    server.listen(port, host, resolve);
  });

  const shownHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
  const url = `http://${shownHost}:${port}/`;
  if (open) openBrowser(url);
  refreshCampaigns().catch(() => {});
  refreshFacepunch().catch(() => {});
  refreshFacepunch({ platform: 'kick' }).catch(() => {});
  const facepunchTimer = setInterval(() => {
    refreshFacepunch().catch(() => {});
    refreshFacepunch({ platform: 'kick' }).catch(() => {});
  }, FACEPUNCH_CHECK_INTERVAL_MS);
  facepunchTimer.unref?.();

  return {
    url,
    server,
    close: () =>
      new Promise((resolve) => {
        clearInterval(facepunchTimer);
        stopMiner();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
