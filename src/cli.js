import readline from 'node:readline';
import {
  resolveAuth,
  deviceLogin,
  tokenLogin,
  validateToken,
  saveAuth,
  clearStoredAuth,
  loadStoredAuth,
  authFilePath,
} from './auth.js';
import { GqlClient } from './gql.js';
import { Miner, fetchCampaigns, sortCampaigns } from './miner.js';
import { PUBLIC_CLIENT_ID, DEFAULT_WATCH_INTERVAL_MS } from './constants.js';
import { campaignUrl, gameUrl, DROPS_INVENTORY_URL } from './links.js';
import { loadStreams, addStream, removeStream, streamsFilePath, channelLink } from './streams.js';
import { checkFacepunch, markAutoStreamers, FACEPUNCH_URL, facepunchStatePath } from './facepunch.js';

const HELP = `twitch-drops - mine Twitch drops and claim rewards automatically

Usage:
  twitch-drops                    Open the local web interface (same as "ui")
  twitch-drops login              Log in with Twitch (device code, or paste a token)
  twitch-drops logout             Remove the saved login
  twitch-drops whoami             Show the logged-in account
  twitch-drops list [--json]      List Rust drops campaigns and progress
  twitch-drops mine [options]     Watch drops channels and auto-claim rewards
  twitch-drops streams [list] [--kick]  Show your stream list
  twitch-drops streams add <channel> [--kick]     Add a channel to the stream list
  twitch-drops streams remove <channel> [--kick]  Remove a channel from the stream list
  twitch-drops facepunch [options]  Check twitch.facepunch.com or kick.facepunch.com for new Rust drops
  twitch-drops ui [options]       Open a local web interface (login, drops, mining)
  twitch-drops help               Show this help

Login options:
  --token=<token>                 Save an existing Twitch access token (no Client ID needed)
  --token                         Ask for the token. Input is hidden.
  Without --token: uses the device code flow. If TWITCH_CLIENT_ID is not set,
  login asks for a token in a hidden prompt instead.

Only Rust drops campaigns are used. When the stream list is not empty, mining
watches only the channels in that list.

Streams options:
  --kick                          Use the Kick stream list instead of the Twitch stream list

Facepunch options:
  --kick                          Check kick.facepunch.com and use the Kick stream list
  --json                          Print the current Rust drop round as JSON
  --add-streamers                 Add the streamer channels of the round to the stream list

Mine options:
  --interval=<seconds>            Seconds between watch requests (default ${DEFAULT_WATCH_INTERVAL_MS / 1000})
  --priority=<mode>               ending-soonest (default) or lowest-remaining
  --no-pubsub                     Turn off live drop events (auto claim still works)
  --debug                         Show debug logs

UI options:
  --port=<number>                 Port for the web interface (default 4173)
  --host=<address>                Address to bind (default 127.0.0.1)
  --no-open                       Do not open the browser automatically

Environment:
  TWITCH_CLIENT_ID                Client ID of your own Public Twitch app (for "login")
  TWITCH_CLIENT_SECRET            Optional, only for confidential apps
  TWITCH_OAUTH_TOKEN              Use an existing access token instead of a saved login
  TWITCH_DROPS_CONFIG_DIR         Where to store the login (default ~/.config/twitch-drops)
`;

function makeLogger(debug) {
  const levels = { debug: 'DEBUG', info: 'INFO ', warn: 'WARN ', error: 'ERROR' };
  return (level, message) => {
    if (level === 'debug' && !debug) return;
    const time = new Date().toTimeString().slice(0, 8);
    const stream = level === 'error' ? console.error : console.log;
    stream(`${time} ${levels[level] ?? 'INFO '} ${message}`);
  };
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (const arg of argv) {
    if (arg.startsWith('--')) {
      const [key, ...rest] = arg.slice(2).split('=');
      flags[key] = rest.length > 0 ? rest.join('=') : true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function formatDuration(ms) {
  if (ms <= 0) return '0m';
  const totalMinutes = Math.floor(ms / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function progressBar(current, required, width = 12) {
  const ratio = required > 0 ? Math.min(Math.max(current / required, 0), 1) : 1;
  const filled = Math.round(ratio * width);
  return `[${'#'.repeat(filled)}${'-'.repeat(width - filled)}]`;
}

function printCampaigns(campaigns, now = new Date()) {
  const sorted = sortCampaigns(campaigns, now);
  if (sorted.length === 0) {
    console.log('No drops campaigns found for this account.');
    return;
  }
  for (const campaign of sorted) {
    let state;
    if (campaign.isActive(now)) state = `ACTIVE, ends in ${formatDuration(campaign.endsAt - now)}`;
    else if (campaign.isUpcoming(now)) state = `UPCOMING, starts in ${formatDuration(campaign.startsAt - now)}`;
    else state = 'ENDED';
    const marks = [];
    if (campaign.isActive(now) && !campaign.eligible) marks.push('account not linked');
    const ready = campaign.drops.filter((drop) => drop.canClaim()).length;
    if (ready > 0) marks.push(`${ready} ready to claim`);
    console.log(
      `\n[${state}] ${campaign.game?.name ?? 'Unknown game'} - ${campaign.name} ` +
        `(${campaign.claimedDrops}/${campaign.totalDrops} drops)${marks.length ? `  (${marks.join(', ')})` : ''}`,
    );
    console.log(`  Drops page: ${campaignUrl(campaign.id)}`);
    if (ready > 0) console.log(`  Claim page: ${DROPS_INVENTORY_URL}`);
    for (const drop of campaign.drops) {
      const rewards = drop.benefits.map((b) => b.name).join(', ') || '(no reward)';
      if (drop.isClaimed) {
        console.log(`  [claimed] ${rewards}`);
      } else if (drop.canClaim()) {
        console.log(`  [READY TO CLAIM] ${rewards}`);
      } else if (drop.requiredMinutes > 0) {
        const bar = progressBar(drop.currentMinutes, drop.requiredMinutes);
        console.log(
          `  ${bar} ${drop.currentMinutes}/${drop.requiredMinutes} min - ${rewards}`,
        );
      } else {
        console.log(`  [bonus] ${rewards}`);
      }
    }
  }
  console.log('');
}

function campaignToJson(campaign) {
  return {
    id: campaign.id,
    name: campaign.name,
    game: campaign.game?.name ?? null,
    url: campaignUrl(campaign.id),
    gameUrl: gameUrl(campaign.game?.slug),
    status: campaign.status,
    startsAt: campaign.startsAt.toISOString(),
    endsAt: campaign.endsAt.toISOString(),
    active: campaign.isActive(),
    upcoming: campaign.isUpcoming(),
    eligible: campaign.eligible,
    linked: campaign.linked,
    claimedDrops: campaign.claimedDrops,
    totalDrops: campaign.totalDrops,
    drops: campaign.drops.map((drop) => drop.info),
  };
}

function readPipedToken() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data.trim()));
    process.stdin.on('error', reject);
  });
}

function promptToken() {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = () => {};
    process.stdout.write('Paste your Twitch access token (input is hidden): ');
    rl.question('', (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer.trim());
    });
  });
}

async function askToken() {
  return process.stdin.isTTY ? promptToken() : readPipedToken();
}

async function cmdLogin(flags) {
  const stored = loadStoredAuth();
  // A saved client ID works for device login only when it came with a refresh token.
  const storedClientId = stored?.refreshToken ? stored.clientId : null;
  const clientId = process.env.TWITCH_CLIENT_ID || storedClientId || null;
  const clientSecret =
    process.env.TWITCH_CLIENT_SECRET || (stored?.refreshToken ? stored.clientSecret : null) || null;

  let token = null;
  if (typeof flags.token === 'string') token = flags.token;
  else if (flags.token === true) {
    token = await askToken();
    if (!token) throw new Error('No token given. Paste a Twitch access token after --token, or set TWITCH_OAUTH_TOKEN.');
  }
  else if (process.env.TWITCH_OAUTH_TOKEN) token = process.env.TWITCH_OAUTH_TOKEN;
  else if (!clientId) {
    // No app Client ID, so the device flow cannot start. Ask for a token.
    token = await askToken();
    if (!token) {
      throw new Error(
        'No client ID. Create a Public app at https://dev.twitch.tv/console/apps and set TWITCH_CLIENT_ID, ' +
          'or run "twitch-drops login --token=<token>".',
      );
    }
  }

  if (token) {
    let saved;
    try {
      saved = await tokenLogin(token);
    } catch (err) {
      throw new Error(`Token login failed: ${err.message}`);
    }
    console.log(`Logged in as ${saved.login} (Twitch ID ${saved.userId}).`);
    console.log(`Login saved to ${authFilePath()}`);
    return;
  }

  const auth = await deviceLogin({ clientId, clientSecret });
  const info = await validateToken(auth.accessToken);
  const saved = {
    ...auth,
    accessToken: auth.accessToken,
    userId: String(info.user_id),
    login: info.login,
  };
  if (!saved.clientId) saved.clientId = info.client_id;
  saveAuth(saved);
  console.log(`Logged in as ${info.login} (Twitch ID ${info.user_id}).`);
  console.log(`Login saved to ${authFilePath()}`);
}

async function cmdLogout() {
  clearStoredAuth();
  console.log(`Logged out. Removed ${authFilePath()}.`);
}

async function cmdWhoami() {
  const auth = await resolveAuth();
  console.log(`Logged in as ${auth.login} (user ID ${auth.userId}).`);
}

async function cmdList(flags) {
  const auth = await resolveAuth();
  const gql = new GqlClient({ clientId: auth.clientId, token: auth.accessToken });
  const campaigns = await fetchCampaigns(gql, auth.userId);
  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          account: auth.login,
          twitchId: auth.userId,
          userId: auth.userId,
          inventoryUrl: DROPS_INVENTORY_URL,
          campaigns: sortCampaigns(campaigns).map(campaignToJson),
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(`Account: ${auth.login}`);
  console.log(`Twitch ID: ${auth.userId}`);
  console.log(`Drops inventory: ${DROPS_INVENTORY_URL}`);
  printCampaigns(campaigns);
}

async function cmdMine(flags) {
  const auth = await resolveAuth({ log: makeLogger(false) });
  const debug = Boolean(flags.debug);
  const intervalSeconds = flags.interval !== undefined ? Number(flags.interval) : DEFAULT_WATCH_INTERVAL_MS / 1000;
  if (!Number.isFinite(intervalSeconds) || intervalSeconds < 5) {
    throw new Error('--interval must be a number of seconds, 5 or more.');
  }
  const priority = typeof flags.priority === 'string' ? flags.priority : 'ending-soonest';
  const log = makeLogger(debug);

  const miner = new Miner({
    auth,
    watchIntervalMs: intervalSeconds * 1000,
    priority,
    usePubSub: !flags['no-pubsub'],
    streams: loadStreams(),
    log,
  });

  log('info', `Logged in as ${auth.login} (user ID ${auth.userId}).`);
  log('info', `Mining drops. Press Ctrl+C to stop.`);

  let stopping = false;
  const shutdown = () => {
    if (stopping) process.exit(1);
    stopping = true;
    log('info', 'Stopping...');
    miner.stop();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await miner.start();
}

async function cmdStreams(args, flags = {}) {
  const platform = flags.kick ? 'kick' : 'twitch';
  const listName = platform === 'kick' ? 'Kick stream list' : 'Stream list';
  const kickHint = platform === 'kick' ? ' --kick' : '';
  const action = args[0] ?? 'list';
  if (action === 'list') {
    const list = loadStreams(platform);
    if (list.length === 0) {
      console.log(`${listName} is empty. Add one: twitch-drops streams add <channel>${kickHint}`);
      return;
    }
    console.log(`${listName} (${list.length}) saved in ${streamsFilePath(platform)}:`);
    for (const login of list) console.log(`  ${login}  ${channelLink(login, platform)}`);
    return;
  }
  if (action === 'add' || action === 'remove' || action === 'delete' || action === 'del') {
    const names = args.slice(1);
    if (names.length === 0) {
      throw new Error(`Say which channel: twitch-drops streams ${action} <channel>${kickHint}`);
    }
    for (const name of names) {
      if (action === 'add') {
        const res = addStream(name, platform);
        console.log(
          res.added ? `Added ${res.login}.` : `${res.login} is already in the ${platform === 'kick' ? 'Kick stream list' : 'list'}.`,
        );
      } else {
        const res = removeStream(name, platform);
        console.log(
          res.removed ? `Removed ${res.login}.` : `${res.login} is not in the ${platform === 'kick' ? 'Kick stream list' : 'list'}.`,
        );
      }
    }
    return;
  }
  throw new Error(`Unknown streams action "${action}". Use list, add, or remove.`);
}

function formatUtc(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${d.toISOString().replace('T', ' ').slice(0, 16)} UTC`;
}

async function cmdFacepunch(flags) {
  const platform = flags.kick ? 'kick' : 'twitch';
  const label = platform === 'kick' ? 'Kick' : 'Twitch';
  const listName = platform === 'kick' ? 'Kick stream list' : 'stream list';
  const kickFlag = platform === 'kick' ? ' --kick' : '';
  const info = await checkFacepunch({ platform });
  let added = null;
  if (flags['add-streamers']) {
    added = [];
    for (const login of info.streamers) {
      const result = addStream(login, platform);
      if (result.added) added.push(login);
    }
    if (added.length > 0) markAutoStreamers(platform, added);
  }

  if (flags.json) {
    console.log(JSON.stringify({ ...info, added }, null, 2));
    return;
  }

  const roundLabel = `${label} Drops${info.round !== null ? ` ${info.round}` : ''}` +
    (info.subtitle ? ` - ${info.subtitle}` : '');
  console.log(`Page: ${info.url}`);
  console.log(roundLabel);
  if (info.title) console.log(`Title: ${info.title}`);
  if (info.startsAt && info.endsAt) {
    console.log(`Dates: ${formatUtc(info.startsAt)} - ${formatUtc(info.endsAt)} (${info.status})`);
  }
  if (info.firstCheck) console.log(`First check saved to ${facepunchStatePath(platform)}.`);
  if (info.removedStreamers?.length) {
    console.log(
      `Removed finished streamer channel(s) from the ${listName}: ${info.removedStreamers.join(', ')}`,
    );
  }
  if (info.isNew) {
    console.log(
      info.isNewRound
        ? `NEW: Facepunch published a new Rust drop round on ${label}.`
        : `NEW: ${info.newDrops.length} new drop(s) added.`,
    );
    for (const drop of info.newDrops) {
      console.log(`  + ${drop.name}${drop.streamer ? ` (watch ${drop.streamer})` : ' (any Rust drops stream)'}`);
    }
  } else if (!info.firstCheck) {
    console.log('No new drops since the last check.');
  }

  console.log(`Drops (${info.drops.length}):`);
  for (const drop of info.drops) {
    const who = drop.streamer ? `watch ${drop.streamer}` : 'any Rust drops stream';
    console.log(`  [${who}] ${drop.minutes} min - ${drop.name}`);
  }
  if (info.streamers.length > 0) {
    console.log(`Streamer channels (${info.streamers.length}): ${info.streamers.join(', ')}`);
  } else {
    console.log('No streamer-specific drops in this round. All drops work on any Rust drops channel.');
  }
  if (added) {
    console.log(
      added.length > 0
        ? `Added ${added.length} streamer channel(s) to the ${listName}: ${added.join(', ')}`
        : `All streamer channels are already in the ${listName}.`,
    );
  } else if (info.streamers.length > 0) {
    console.log(`Add streamer channels to your ${listName}: twitch-drops facepunch${kickFlag} --add-streamers`);
  }
}

async function cmdUi(flags, rest = []) {
  const args = [...rest];
  let rawPort = flags.port;
  if (rawPort === true) rawPort = args.shift();
  let rawHost = flags.host;
  if (rawHost === true) rawHost = args.shift();
  const port = rawPort !== undefined ? Number(rawPort) : 4173;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('--port must be a whole number from 1024 to 65535.');
  }
  const host = typeof rawHost === 'string' ? rawHost : '127.0.0.1';
  const { startUi } = await import('./ui.js');
  const ui = await startUi({ port, host, open: !flags['no-open'] });
  console.log(`twitch-drops interface: ${ui.url}`);
  console.log('Press Ctrl+C to stop.');
  const shutdown = () => {
    ui.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

export async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const command = positional[0] ?? 'ui';

  switch (command) {
    case 'login':
      await cmdLogin(flags);
      break;
    case 'logout':
      await cmdLogout();
      break;
    case 'whoami':
      await cmdWhoami();
      break;
    case 'list':
      await cmdList(flags);
      break;
    case 'mine':
      await cmdMine(flags);
      break;
    case 'streams':
      await cmdStreams(positional.slice(1), flags);
      break;
    case 'facepunch':
      await cmdFacepunch(flags);
      break;
    case 'ui':
      await cmdUi(flags, positional.slice(1));
      break;
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      break;
    default:
      console.error(`Unknown command: ${command}\n`);
      console.log(HELP);
      process.exitCode = 2;
  }
}

export { PUBLIC_CLIENT_ID };
