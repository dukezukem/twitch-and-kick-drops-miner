import { EventEmitter } from 'node:events';
import { GqlClient } from './gql.js';
import { Campaign } from './models.js';
import { PubSub } from './pubsub.js';
import * as tw from './twitch.js';
import { loadStreams, normalizeLogin } from './streams.js';
import { checkFacepunch, cleanupClaimedStreamerDrops, FACEPUNCH_CHECK_INTERVAL_MS } from './facepunch.js';
import {
  DEFAULT_WATCH_INTERVAL_MS,
  DEFAULT_INVENTORY_INTERVAL_MS,
  PROGRESS_CHECK_INTERVAL_MS,
  PUBLIC_CLIENT_ID,
} from './constants.js';

const PRIORITIES = new Set(['ending-soonest', 'lowest-remaining']);

/** Merge two data trees. Values from `primary` win. */
function mergeData(primary, secondary) {
  const merged = {};
  const keys = new Set([...Object.keys(primary), ...Object.keys(secondary)]);
  for (const key of keys) {
    const inPrimary = key in primary;
    const inSecondary = key in secondary;
    if (inPrimary && inSecondary) {
      const vp = primary[key];
      const vs = secondary[key];
      if (vp && vs && typeof vp === 'object' && typeof vs === 'object' && !Array.isArray(vp) && !Array.isArray(vs)) {
        merged[key] = mergeData(vp, vs);
      } else {
        merged[key] = vp;
      }
    } else if (inPrimary) {
      merged[key] = primary[key];
    } else {
      merged[key] = secondary[key];
    }
  }
  return merged;
}

/** Merge a campaign: the inventory copy wins, details fill the gaps. Drops merge per drop ID. */
function mergeCampaign(primary, secondary) {
  const merged = mergeData(primary, secondary);
  if (Array.isArray(primary.timeBasedDrops) && Array.isArray(secondary.timeBasedDrops)) {
    const detailDrops = new Map(secondary.timeBasedDrops.map((drop) => [drop.id, drop]));
    const primaryDrops = new Map(primary.timeBasedDrops.map((drop) => [drop.id, drop]));
    const order = secondary.timeBasedDrops.map((drop) => drop.id);
    for (const id of primaryDrops.keys()) if (!order.includes(id)) order.push(id);
    merged.timeBasedDrops = order.map((id) => {
      const detail = detailDrops.get(id);
      const live = primaryDrops.get(id);
      if (live && detail) return mergeData(live, detail);
      return live ?? detail;
    });
  }
  return merged;
}

/** Build Campaign models from the Inventory and DropCampaignDetails responses. */
export function buildCampaigns({ inventory, details }) {
  const claimedBenefits = new Map(
    (inventory.gameEventDrops ?? []).map((benefit) => [benefit.id, new Date(benefit.lastAwardedAt)]),
  );
  const byId = new Map();
  for (const campaign of details) byId.set(campaign.id, campaign);
  // Campaigns from the inventory carry the account's live self edges, so they win.
  for (const campaign of inventory.campaignsInProgress ?? []) {
    const detail = byId.get(campaign.id);
    byId.set(campaign.id, detail ? mergeCampaign(campaign, detail) : campaign);
  }
  const campaigns = [];
  for (const data of byId.values()) {
    if (!data?.game) continue;
    campaigns.push(new Campaign(data, claimedBenefits));
  }
  return campaigns;
}

/** Sort campaigns: active first (ending soonest), then upcoming, then expired. */
export function sortCampaigns(campaigns, now = new Date()) {
  return [...campaigns].sort((a, b) => {
    const rank = (c) => (c.isActive(now) ? 0 : c.isUpcoming(now) ? 1 : 2);
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    if (rank(a) === 1) return a.startsAt - b.startsAt;
    return a.endsAt - b.endsAt;
  });
}

/** Only Rust drops campaigns are used. */
export function isRustCampaign(campaign) {
  return (
    String(campaign.game?.slug ?? '').toLowerCase() === 'rust' ||
    String(campaign.game?.name ?? '').toLowerCase() === 'rust'
  );
}

/** Fetch all Rust campaigns (in-progress + active + upcoming) for an account. */
export async function fetchCampaigns(gql, userId) {
  const [inventory, dashboard] = await Promise.all([
    tw.fetchInventory(gql),
    tw.fetchDashboardCampaigns(gql),
  ]);
  const ids = new Set();
  for (const campaign of dashboard) {
    if (campaign.status === 'ACTIVE' || campaign.status === 'UPCOMING') ids.add(campaign.id);
  }
  for (const campaign of inventory.campaignsInProgress ?? []) ids.add(campaign.id);
  const details = ids.size > 0 ? await tw.fetchCampaignDetails(gql, userId, [...ids]) : [];
  return buildCampaigns({ inventory, details }).filter(isRustCampaign);
}

function describeCampaign(campaign) {
  const fixed = (n) => Number(n).toFixed(1).replace(/\.0$/, '');
  return `${campaign.game?.name ?? 'Unknown game'} - ${campaign.name} (${campaign.claimedDrops}/${campaign.totalDrops} drops)`;
}

/**
 * Watches drops-enabled channels for active campaigns, mines watch time,
 * and claims completed drops automatically.
 *
 * Events: "campaigns", "watching", "progress", "claimed", "log".
 */
export class Miner extends EventEmitter {
  constructor({
    auth,
    watchIntervalMs = DEFAULT_WATCH_INTERVAL_MS,
    inventoryIntervalMs = DEFAULT_INVENTORY_INTERVAL_MS,
    priority = 'ending-soonest',
    usePubSub = true,
    streams,
    facepunch = true,
    log = () => {},
  }) {
    super();
    if (!PRIORITIES.has(priority)) {
      throw new Error(`Unknown priority "${priority}". Use "ending-soonest" or "lowest-remaining".`);
    }
    this.auth = auth;
    this.gql = new GqlClient({ clientId: auth.clientId, token: auth.accessToken });
    this.pub = new GqlClient({ clientId: PUBLIC_CLIENT_ID });
    this.watchIntervalMs = watchIntervalMs;
    this.inventoryIntervalMs = inventoryIntervalMs;
    this.priority = priority;
    this.usePubSub = usePubSub;
    this.checkFacepunchUpdates = facepunch !== false;
    this.lastFacepunchAt = 0;
    this.facepunchInfo = null;
    this.streams = [];
    this.setStreams(streams ?? loadStreams(), { dropCurrent: false });
    this.log = log;

    this.campaigns = new Map();
    this.drops = new Map();
    this.channel = null;
    this.pubsub = null;
    this.claiming = new Set();
    this.inventoryDirty = false;
    this.lastInventoryAt = 0;
    this.lastProgressAt = 0;
    this.stopping = false;
    this._sleepTimer = null;
    this._wakeFn = null;
  }

  /** Replace the channel list. When the list is not empty, only these channels are watched. */
  setStreams(list, { dropCurrent = true } = {}) {
    const next = [];
    for (const item of list ?? []) {
      try {
        const login = normalizeLogin(item);
        if (!next.includes(login)) next.push(login);
      } catch {
        // skip invalid entries
      }
    }
    this.streams = next;
    if (dropCurrent && next.length > 0 && this.channel && !next.includes(this.channel.login)) {
      this._setChannel(null);
      this._wake();
    }
  }

  async start() {
    this.stopping = false;
    if (this.streams.length > 0) {
      this.log('info', `Stream list: ${this.streams.join(', ')}. Only these channels are watched.`);
    }
    if (this.usePubSub) {
      this.pubsub = new PubSub({
        userId: this.auth.userId,
        token: this.auth.accessToken,
        log: this.log,
      });
      this.pubsub.on('connected', () => this.log('info', 'Live drop events connected.'));
      this.pubsub.on('disconnected', () => this.log('debug', 'Live drop events disconnected. Reconnecting...'));
      this.pubsub.on('drops', (message) => {
        this._onDropEvent(message).catch((err) => this.log('warn', `Drop event error: ${err.message}`));
      });
      this.pubsub.start();
    }

    while (!this.stopping) {
      try {
        await this._tick();
      } catch (err) {
        this.log('error', err.message);
        await this._sleep(5000);
      }
    }
  }

  stop() {
    this.stopping = true;
    this.pubsub?.stop();
    this._wake();
  }

  /** Ordered list of campaigns for display. */
  list() {
    return sortCampaigns([...this.campaigns.values()]);
  }

  async _tick() {
    if (this.checkFacepunchUpdates) await this._checkFacepunch();

    const sinceInventory = Date.now() - this.lastInventoryAt;
    if (sinceInventory > this.inventoryIntervalMs || (this.inventoryDirty && sinceInventory > 15_000)) {
      try {
        await this._refreshInventory();
      } catch (err) {
        this.log('warn', `Could not load drops: ${err.message}`);
      }
    }

    // Drop the current channel when its campaign is no longer earnable.
    if (this.channel) {
      const campaign = this.campaigns.get(this.channel.campaignId);
      if (!campaign || !campaign.hasEarnable()) {
        this._setChannel(null);
      }
    }

    if (!this.channel) await this._selectChannel();

    let watched = false;
    if (this.channel) {
      const channel = this.channel;
      const result = await tw.sendWatch(channel.login, this.pub);
      if (result.ok) {
        watched = true;
        this.log(
          'debug',
          `Watch sent on ${channel.login} (${result.chunks} chunks, campaign ${channel.campaignId})`,
        );
      } else {
        this.log('warn', `Watch failed on ${channel.login}: ${result.error ?? 'stream offline'}`);
        if (this.channel === channel) this._setChannel(null);
        await this._refreshAfterFailure();
        return;
      }
    }

    await this._claimReady();

    if (this.channel && Date.now() - this.lastProgressAt >= PROGRESS_CHECK_INTERVAL_MS) {
      await this._checkProgress();
    }

    if (watched) await this._sleep(this.watchIntervalMs);
    else await this._sleep(Math.max(this.watchIntervalMs, 60_000));
  }

  /** Check twitch.facepunch.com and kick.facepunch.com for a new Rust drop round and log it. */
  async _checkFacepunch() {
    if (Date.now() - this.lastFacepunchAt < FACEPUNCH_CHECK_INTERVAL_MS) return;
    this.lastFacepunchAt = Date.now();
    for (const platform of ['twitch', 'kick']) {
      const kick = platform === 'kick';
      const host = kick ? 'kick.facepunch.com' : 'twitch.facepunch.com';
      try {
        const info = await checkFacepunch({ platform });
        if (!kick) this.facepunchInfo = info;
        if (info.removedStreamers?.length) {
          if (!kick) this.setStreams(loadStreams());
          this.log(
            'info',
            `Removed finished streamer channel${info.removedStreamers.length === 1 ? '' : 's'} from the ${kick ? 'Kick stream list' : 'stream list'}: ${info.removedStreamers.join(', ')}`,
          );
        }
        if (!info.isNew) continue;
        const label = [info.title, info.round != null ? `(round ${info.round})` : ''].filter(Boolean).join(' ');
        this.log(
          'info',
          `NEW Rust drops on ${host}: ${label || 'new drop round'}. ` +
            `${info.drops.length} drop(s)` +
            (info.streamers.length > 0 ? `, streamer drops for: ${info.streamers.join(', ')}.` : '.'),
        );
        if (kick && info.streamers.length > 0) {
          this.log(
            'info',
            'Add the Kick streamer channels to your Kick stream list: twitch-drops facepunch --kick --add-streamers',
          );
        } else if (!kick && info.streamers.length > 0 && this.streams.length === 0) {
          this.log('info', 'Add the streamer channels to your stream list: twitch-drops facepunch --add-streamers');
        }
        this.emit('facepunch', info);
      } catch (err) {
        this.log('debug', `${host} check failed: ${err.message}`);
      }
    }
  }

  async _refreshAfterFailure() {
    // Channel may have gone offline or the campaign may have finished.
    // Re-read the inventory (rate limited) and wait before the next attempt.
    const sinceInventory = Date.now() - this.lastInventoryAt;
    if (sinceInventory > 30_000) {
      try {
        await this._refreshInventory();
      } catch (err) {
        this.log('debug', `Inventory refresh failed: ${err.message}`);
      }
    }
    await this._sleep(Math.max(this.watchIntervalMs, 30_000));
  }

  async _refreshInventory() {
    const campaigns = await fetchCampaigns(this.gql, this.auth.userId);
    const previousDrops = this.drops;

    const nextDrops = new Map();
    for (const campaign of campaigns) {
      for (const drop of campaign.drops) {
        const old = previousDrops.get(drop.id);
        if (old && !drop.isClaimed) drop.wsMinutes = old.wsMinutes;
        nextDrops.set(drop.id, drop);
      }
    }

    this.campaigns = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
    this.drops = nextDrops;
    this.lastInventoryAt = Date.now();
    this.inventoryDirty = false;

    const active = campaigns.filter((c) => c.isActive() && c.eligible && c.hasEarnable());
    const remaining = campaigns
      .filter((c) => c.isActive() && c.eligible)
      .reduce((sum, c) => sum + c.drops.filter((d) => !d.isClaimed && d.requiredMinutes > 0).length, 0);
    const ready = [...nextDrops.values()].filter((d) => d.canClaim()).length;
    this.log(
      'info',
      `Drops loaded: ${active.length} active campaign(s), ${remaining} drop(s) left` +
        (ready > 0 ? `, ${ready} ready to claim` : '') + '.',
    );
    this.emit('campaigns', this.list());

    // Remove streamer channels whose streamer drops are already claimed.
    this._cleanupClaimedStreamers();

    // Claim anything that is already complete.
    await this._claimReady();
  }

  /** Remove auto-added Twitch streamer channels when all their streamer drops are claimed. */
  _cleanupClaimedStreamers() {
    const knownNames = [];
    const remainingNames = [];
    for (const campaign of this.campaigns.values()) {
      for (const drop of campaign.drops) {
        const names = [drop.name, ...drop.benefits.map((benefit) => benefit.name)];
        knownNames.push(...names);
        if (!drop.isClaimed) remainingNames.push(...names);
      }
    }
    if (knownNames.length === 0) return;
    const removed = cleanupClaimedStreamerDrops('twitch', { knownNames, remainingNames });
    if (removed.length === 0) return;
    this.setStreams(loadStreams());
    this.log(
      'info',
      `Removed finished streamer channel${removed.length === 1 ? '' : 's'} from the stream list: ${removed.join(', ')}`,
    );
  }

  _setChannel(channel) {
    const changed =
      (channel?.id ?? null) !== (this.channel?.id ?? null) ||
      (channel?.campaignId ?? null) !== (this.channel?.campaignId ?? null);
    this.channel = channel;
    if (changed) {
      if (channel) {
        this.log(
          'info',
          `Watching ${channel.login} for "${channel.campaignName}" (${channel.campaignGame}).`,
        );
      }
      this.emit('watching', channel ? {
        login: channel.login,
        id: channel.id,
        campaignId: channel.campaignId,
        campaignName: channel.campaignName,
        game: channel.campaignGame,
      } : null);
    }
  }

  /** Pick the best campaign with a live, drops-enabled channel. */
  async _selectChannel() {
    const now = new Date();
    const candidates = [...this.campaigns.values()].filter(
      (campaign) => campaign.isActive(now) && campaign.eligible && campaign.hasEarnable(now),
    );
    if (candidates.length === 0) {
      this.log('info', 'No earnable drops right now. Waiting for new campaigns...');
      return;
    }
    candidates.sort((a, b) => {
      if (this.priority === 'lowest-remaining') {
        const diff = a.remainingMinutes - b.remainingMinutes;
        if (diff !== 0) return diff;
      }
      return a.endsAt - b.endsAt;
    });

    for (const campaign of candidates) {
      const channel = await this._findChannelFor(campaign);
      if (channel) {
        this._setChannel({
          ...channel,
          campaignId: campaign.id,
          campaignName: campaign.name,
          campaignGame: campaign.game?.name ?? 'Unknown game',
        });
        return;
      }
      this.log('debug', `No live channel found for "${campaign.name}" right now.`);
    }
    if (this.streams.length > 0) {
      this.log(
        'info',
        'None of your streams are live for an active Rust drops campaign right now. Waiting...',
      );
    } else {
      this.log('debug', `Searched ${candidates.length} active campaign(s); no live drops channel found.`);
    }
  }

  async _findChannelFor(campaign) {
    const verify = async (candidate) => {
      if (!candidate.stream) return false;
      try {
        const ids = await tw.getAvailableDrops(this.gql, candidate.id);
        if (ids.includes(campaign.id)) return true;
      } catch {
        // fall through to the game check
      }
      return (
        candidate.dropsEnabled === true &&
        Boolean(candidate.stream.game?.id) &&
        candidate.stream.game.id === campaign.game?.id
      );
    };

    // 1. Channels from the user's stream list. When the list is not empty, use only these.
    for (const login of this.streams) {
      try {
        const info = await tw.getStreamInfo(this.gql, login);
        if (!info?.stream) continue;
        const candidate = {
          id: info.id,
          login: info.login,
          displayName: info.displayName,
          stream: info.stream,
        };
        if (await verify(candidate)) return candidate;
      } catch {
        // try the next channel
      }
    }
    if (this.streams.length > 0) return null;

    // 2. Channels listed in the campaign's allow list.
    for (const acl of campaign.aclChannels.slice(0, 10)) {
      try {
        const info = await tw.getStreamInfo(this.gql, acl.login);
        if (!info?.stream) continue;
        const candidate = {
          id: info.id,
          login: info.login,
          displayName: info.displayName,
          stream: info.stream,
        };
        if (await verify(candidate)) return candidate;
      } catch {
        // try the next channel
      }
    }

    // 3. Any live drops-enabled stream of the campaign's game.
    if (!campaign.game?.slug) return null;
    let live = [];
    try {
      live = await tw.getLiveStreams(this.gql, campaign.game.slug, 30);
    } catch (err) {
      this.log('debug', `Game directory failed for ${campaign.game.slug}: ${err.message}`);
      return null;
    }
    for (const candidate of live.slice(0, 8)) {
      if (await verify({ ...candidate, dropsEnabled: true })) return candidate;
    }
    return null;
  }

  async _onDropEvent(message) {
    const type = message?.type;
    if (type !== 'drop-progress' && type !== 'drop-claim') return;
    const data = message.data ?? {};
    const drop = this.drops.get(data.drop_id);

    if (type === 'drop-claim') {
      if (!drop) {
        this.log('warn', `Got a claim for an unknown drop (${data.drop_id}). Refreshing drops.`);
        this.inventoryDirty = true;
        this._wake();
        return;
      }
      if (data.drop_instance_id) drop.claimId = data.drop_instance_id;
      await this._claimDrop(drop);
      return;
    }

    // drop-progress
    if (!drop) return;
    const minutes = Number(data.current_progress_min ?? 0);
    if (Number.isFinite(minutes) && minutes > drop.wsMinutes) {
      drop.wsMinutes = Math.min(minutes, Math.max(drop.requiredMinutes, minutes));
      this._logProgress(drop);
    }
  }

  _logProgress(drop) {
    this.log(
      'info',
      `Progress: ${drop.name} (${drop.campaign.game?.name ?? 'Unknown game'}) ` +
        `${drop.currentMinutes}/${drop.requiredMinutes} min`,
    );
    this.emit('progress', drop.info);
  }

  async _checkProgress() {
    if (!this.channel) return;
    this.lastProgressAt = Date.now();
    try {
      const session = await tw.getCurrentDrop(this.gql, this.channel.id);
      if (!session) return;
      const drop = this.drops.get(session.dropID);
      if (!drop) return;
      const minutes = Number(session.currentMinutesWatched ?? 0);
      if (Number.isFinite(minutes) && minutes > drop.wsMinutes) {
        drop.wsMinutes = minutes;
        this._logProgress(drop);
      }
      if (drop.currentMinutes >= drop.requiredMinutes && !drop.isClaimed && !drop.claimId) {
        // The drop is complete but the claim ID is not known yet.
        this.inventoryDirty = true;
      }
    } catch (err) {
      this.log('debug', `Progress check failed: ${err.message}`);
    }
  }

  /** Claim every drop that has a claim ID and is not claimed yet. */
  async _claimReady() {
    for (const drop of this.drops.values()) {
      if (this.stopping) return;
      if (!drop.canClaim() || !drop.claimId) continue;
      await this._claimDrop(drop);
    }
  }

  async _claimDrop(drop) {
    if (drop.isClaimed || !drop.claimId) return false;
    const claimId = drop.claimId;
    if (this.claiming.has(claimId)) return false;
    this.claiming.add(claimId);
    try {
      const ok = await tw.claimDropReward(this.gql, claimId);
      if (!ok) {
        this.log('warn', `Claim failed for "${drop.name}". Will retry.`);
        return false;
      }
      if (!drop.isClaimed) {
        drop.isClaimed = true;
        drop.realMinutes = drop.requiredMinutes;
        this.log(
          'info',
          `CLAIMED: ${drop.name} (${drop.campaign.game?.name ?? 'Unknown game'}) ` +
            `[${drop.campaign.claimedDrops}/${drop.campaign.totalDrops} drops]`,
        );
        this.emit('claimed', drop.info);
        this.inventoryDirty = true;
        this._wake();
        this._cleanupClaimedStreamers();
        if (!drop.campaign.hasEarnable()) {
          if (this.channel?.campaignId === drop.campaign.id) this._setChannel(null);
        }
      }
      return true;
    } finally {
      this.claiming.delete(claimId);
    }
  }

  _sleep(ms) {
    if (this.stopping) return Promise.resolve();
    return new Promise((resolve) => {
      this._wakeFn = resolve;
      this._sleepTimer = setTimeout(() => {
        this._sleepTimer = null;
        this._wakeFn = null;
        resolve();
      }, ms);
      this._sleepTimer.unref?.();
    });
  }

  _wake() {
    if (this._sleepTimer) {
      clearTimeout(this._sleepTimer);
      this._sleepTimer = null;
    }
    const wake = this._wakeFn;
    this._wakeFn = null;
    wake?.();
  }
}

