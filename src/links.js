/** Twitch web links for campaigns, drops, games, and channels. */
export const DROPS_INVENTORY_URL = 'https://www.twitch.tv/drops/inventory';

export function campaignUrl(campaignId) {
  return `https://www.twitch.tv/drops/campaigns?dropID=${encodeURIComponent(campaignId)}`;
}

export function gameUrl(slug) {
  return slug ? `https://www.twitch.tv/directory/category/${encodeURIComponent(slug)}` : null;
}

export function channelUrl(login) {
  return `https://www.twitch.tv/${encodeURIComponent(login)}`;
}
