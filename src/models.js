const BADGE_OR_EMOTE = new Set(['BADGE', 'EMOTE']);
const CLAIM_GRACE_MS = 24 * 60 * 60 * 1000;

export class Drop {
  constructor(campaign, data, claimedBenefits = new Map()) {
    this.campaign = campaign;
    this.id = data.id;
    this.name = data.name;
    this.benefits = (data.benefitEdges ?? []).map((edge) => edge.benefit).filter(Boolean);
    this.startsAt = new Date(data.startAt);
    this.endsAt = new Date(data.endAt);
    this.requiredMinutes = data.requiredMinutesWatched ?? 0;
    this.preconditionDrops = (data.preconditionDrops ?? []).map((d) => d.id);

    const self = data.self ?? null;
    this.claimId = self?.dropInstanceID ?? null;
    this.isClaimed = Boolean(self?.isClaimed);
    if (!self) {
      // Without a "self" edge, check whether all benefits were awarded while
      // this drop was active. That is a good sign the drop is already claimed.
      const awarded = this.benefits.map((b) => claimedBenefits.get(b.id)).filter(Boolean);
      if (awarded.length > 0 && awarded.every((dt) => dt >= this.startsAt && dt < this.endsAt)) {
        this.isClaimed = true;
      }
    }

    this.realMinutes = self?.currentMinutesWatched ?? 0;
    this.wsMinutes = 0;
    if (this.isClaimed) this.realMinutes = this.requiredMinutes;
  }

  get currentMinutes() {
    return this.isClaimed ? this.requiredMinutes : Math.max(this.realMinutes, this.wsMinutes);
  }

  get remainingMinutes() {
    return Math.max(this.requiredMinutes - this.currentMinutes, 0);
  }

  get progress() {
    if (this.requiredMinutes <= 0) return 1;
    return Math.min(this.currentMinutes / this.requiredMinutes, 1);
  }

  preconditionsMet() {
    return this.preconditionDrops.every((id) => {
      const drop = this.campaign.drops.find((d) => d.id === id);
      return !drop || drop.isClaimed;
    });
  }

  /** Drop is part of a precondition chain (no reward of its own). */
  isPreconditionForOther() {
    return this.campaign.drops.some((d) => d.preconditionDrops.includes(this.id));
  }

  canEarn(now = new Date()) {
    if (this.isClaimed || this.requiredMinutes <= 0) return false;
    if (this.currentMinutes >= this.requiredMinutes) return false;
    if (this.endsAt <= now || this.startsAt > now) return false;
    if (!this.preconditionsMet()) return false;
    if (this.benefits.length === 0 && !this.isPreconditionForOther()) return false;
    return this.campaign.isActive(now) && this.campaign.eligible;
  }

  canClaim(now = new Date()) {
    if (this.isClaimed || !this.claimId) return false;
    return now.getTime() < this.campaign.endsAt.getTime() + CLAIM_GRACE_MS;
  }

  get info() {
    return {
      id: this.id,
      name: this.name,
      campaignId: this.campaign.id,
      campaignName: this.campaign.name,
      game: this.campaign.game?.name ?? '',
      currentMinutes: this.currentMinutes,
      requiredMinutes: this.requiredMinutes,
      isClaimed: this.isClaimed,
      canClaim: this.canClaim(),
      rewards: this.benefits.map((b) => b.name),
    };
  }
}

export class Campaign {
  constructor(data, claimedBenefits = new Map()) {
    this.id = data.id;
    this.name = data.name;
    this.game = data.game ?? null;
    this.status = data.status ?? 'UNKNOWN';
    this.startsAt = new Date(data.startAt);
    this.endsAt = new Date(data.endAt);
    this.valid = this.status !== 'EXPIRED';
    this.linked = Boolean(data.self?.isAccountConnected);
    const allow = data.allow ?? {};
    this.aclChannels =
      allow.channels && allow.isEnabled !== false
        ? allow.channels.filter((c) => c && c.id && c.login)
        : [];
    this.drops = (data.timeBasedDrops ?? []).map((drop) => new Drop(this, drop, claimedBenefits));
  }

  isActive(now = new Date()) {
    return this.valid && this.startsAt <= now && now < this.endsAt;
  }

  isUpcoming(now = new Date()) {
    return this.valid && now < this.startsAt;
  }

  isExpired(now = new Date()) {
    return !this.valid || this.endsAt <= now;
  }

  get hasBadgeOrEmote() {
    return this.drops.some((drop) =>
      drop.benefits.some((b) => BADGE_OR_EMOTE.has(b.distributionType ?? b.type)),
    );
  }

  /** Campaign rewards can be earned for this account. */
  get eligible() {
    return this.linked || this.hasBadgeOrEmote;
  }

  get totalDrops() {
    return this.drops.length;
  }

  get claimedDrops() {
    return this.drops.filter((drop) => drop.isClaimed).length;
  }

  get finished() {
    return this.drops.every((drop) => drop.isClaimed || drop.requiredMinutes <= 0);
  }

  hasEarnable(now = new Date()) {
    return this.drops.some((drop) => drop.canEarn(now));
  }

  /** Largest remaining watch time across the campaign's drops. */
  get remainingMinutes() {
    return Math.max(0, ...this.drops.map((drop) => drop.remainingMinutes));
  }
}
