import { WEB_USER_AGENT } from './constants.js';

/** data.currentUser.inventory = {dropCampaignsInProgress, gameEventDrops} */
export async function fetchInventory(gql) {
  const data = await gql.request('Inventory');
  const inventory = data.currentUser?.inventory;
  if (!inventory) throw new Error('Twitch returned no inventory. The login may be invalid.');
  return {
    campaignsInProgress: inventory.dropCampaignsInProgress ?? [],
    gameEventDrops: inventory.gameEventDrops ?? [],
  };
}

/** Campaign summaries shown on the drops dashboard (ACTIVE and UPCOMING). */
export async function fetchDashboardCampaigns(gql) {
  const data = await gql.request('Campaigns');
  return data.currentUser?.dropCampaigns ?? [];
}

/** Full campaign details, including the account's own progress and claim IDs. */
export async function fetchCampaignDetails(gql, userId, campaignIds) {
  const results = [];
  for (let i = 0; i < campaignIds.length; i += 20) {
    const chunk = campaignIds.slice(i, i + 20);
    const responses = await Promise.all(
      chunk.map((id) =>
        gql
          .request('CampaignDetails', { channelLogin: String(userId), dropID: id })
          .catch(() => null),
      ),
    );
    for (const response of responses) {
      const campaign = response?.user?.dropCampaign;
      if (campaign) results.push(campaign);
    }
  }
  return results;
}

/** Channel info + current stream, or null when the channel is offline/unknown. */
export async function getStreamInfo(gql, login) {
  const data = await gql.request('GetStreamInfo', { channel: login });
  const user = data.user;
  if (!user) return null;
  return {
    id: String(user.id),
    login: user.login,
    displayName: user.displayName,
    stream: user.stream
      ? {
          broadcastId: String(user.stream.id),
          viewers: user.stream.viewersCount ?? 0,
          game: user.broadcastSettings?.game
            ? {
                id: String(user.broadcastSettings.game.id),
                name: user.broadcastSettings.game.name ?? user.broadcastSettings.game.displayName ?? '',
              }
            : null,
          title: user.broadcastSettings?.title ?? '',
        }
      : null,
  };
}

/** Campaign IDs that can currently be progressed on a channel. */
export async function getAvailableDrops(gql, channelId) {
  const data = await gql.request('AvailableDrops', { channelID: String(channelId) });
  return (data.channel?.viewerDropCampaigns ?? []).map((campaign) => campaign.id);
}

/** Live channels for a game, filtered to drops-enabled streams. */
export async function getLiveStreams(gql, gameSlug, limit = 30) {
  const data = await gql.request('GameDirectory', {
    slug: gameSlug,
    limit,
    options: { systemFilters: ['DROPS_ENABLED'] },
  });
  const edges = data.game?.streams?.edges ?? [];
  return edges
    .map((edge) => edge.node)
    .filter((node) => node?.broadcaster)
    .map((node) => ({
      id: String(node.broadcaster.id),
      login: node.broadcaster.login,
      displayName: node.broadcaster.displayName ?? node.broadcaster.login,
      stream: {
        broadcastId: String(node.id),
        viewers: node.viewersCount ?? 0,
        game: node.game
          ? { id: String(node.game.id), name: node.game.name ?? node.game.displayName ?? '' }
          : null,
        title: node.title ?? '',
      },
    }));
}

/** Current drops session for a channel: {dropID, currentMinutesWatched, ...} or null. */
export async function getCurrentDrop(gql, channelId) {
  const data = await gql.request('CurrentDrop', { channelID: String(channelId) });
  return data.currentUser?.dropCurrentSession ?? null;
}

/** Claim a completed drop. Returns true on success. */
export async function claimDropReward(gql, dropInstanceId) {
  try {
    const data = await gql.request('ClaimDrop', { input: { dropInstanceID: dropInstanceId } });
    const status = data.claimDropRewards?.status;
    return status === 'ELIGIBLE_FOR_ALL' || status === 'DROP_INSTANCE_ALREADY_CLAIMED';
  } catch {
    return false;
  }
}

/** Playback access token for a live channel. */
export async function getPlaybackAccessToken(gql, login) {
  const data = await gql.request('PlaybackAccessToken', { login });
  return data.streamPlaybackAccessToken ?? null;
}

/**
 * Simulate watching a stream without downloading video:
 * fetch the HLS playlist and send HEAD requests for the listed chunks.
 * Twitch counts this as watch time for drops.
 * Returns {ok: true, chunks} or {ok: false, offline?, error?}.
 */
export async function sendWatch(login, gql) {
  try {
    const access = await getPlaybackAccessToken(gql, login);
    if (!access?.value || !access?.signature) return { ok: false, offline: true };

    const masterUrl =
      `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(login)}.m3u8` +
      `?sig=${encodeURIComponent(access.signature)}&token=${encodeURIComponent(access.value)}`;

    const masterRes = await fetch(masterUrl, {
      headers: { 'User-Agent': WEB_USER_AGENT },
      signal: AbortSignal.timeout(20_000),
    });
    const masterText = await masterRes.text();

    const masterError = parsePlaylistError(masterText);
    if (masterError) return { ok: false, offline: /offline|not live/i.test(masterError), error: masterError };

    const variants = masterText
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('http'));
    if (variants.length === 0) return { ok: false, offline: true, error: 'No stream variants in playlist' };

    // The last variant is usually the lowest quality.
    const playlistUrl = variants[variants.length - 1];
    const playlistRes = await fetch(playlistUrl, {
      headers: { 'User-Agent': WEB_USER_AGENT, Connection: 'close' },
      signal: AbortSignal.timeout(20_000),
    });
    if (playlistRes.status >= 400) {
      return { ok: false, offline: playlistRes.status === 404, error: `Playlist HTTP ${playlistRes.status}` };
    }
    const playlistText = (await playlistRes.text()).replace(/"url": ?".+?",/g, '');
    const playlistError = parsePlaylistError(playlistText);
    if (playlistError) return { ok: false, error: playlistError };

    const chunks = playlistText
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('http'));
    if (chunks.length === 0) return { ok: false, error: 'No stream chunks in playlist' };

    for (const chunkUrl of chunks) {
      const headRes = await fetch(chunkUrl, {
        method: 'HEAD',
        headers: { 'User-Agent': WEB_USER_AGENT },
        signal: AbortSignal.timeout(20_000),
      });
      if (headRes.status !== 200) {
        return { ok: false, offline: headRes.status === 404, error: `Chunk HTTP ${headRes.status}` };
      }
    }
    return { ok: true, chunks: chunks.length };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function parsePlaylistError(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    let json = JSON.parse(trimmed);
    if (Array.isArray(json)) json = json[0];
    return typeof json?.error === 'string' ? json.error : null;
  } catch {
    return null;
  }
}
