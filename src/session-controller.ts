import {
  BirdBuddyClient,
  BirdBuddyFetch,
} from './birdbuddy-client';

const DEFAULT_POLL_INTERVAL_MS = 3000;
const DEFAULT_KEEPALIVE_INTERVAL_MS = 25_000;
const ACTIVE_WITHOUT_URL_LIMIT = 4;
const KEEPALIVE_MISSES_BEFORE_LOST = 3;
const WARMUP_TIMEOUT_MS = 45_000;
const WARMUP_POLL_INTERVAL_MS = 2000;
const WARMUP_MIN_SEGMENTS = 3;
const DEFAULT_RECOVERY_COOLDOWN_MS = 120_000;
const NON_STREAMABLE_FEEDER_STATES = new Set([
  'DEEP_SLEEP',
  'OFFLINE',
  'FIRMWARE_UPDATE',
  'FACTORY_RESET',
  'PENDING_FACTORY_RESET',
  'PENDING_REMOVAL',
]);

interface SessionControllerOptions {
  startTimeoutSeconds?: number;
  request?: BirdBuddyFetch;
  pollIntervalMs?: number;
  keepaliveIntervalMs?: number;
  warmupTimeoutMs?: number;
  warmupPollIntervalMs?: number;
  recoveryCooldownMs?: number;
}

interface ActiveSession {
  feederId: string;
  streamUrl: string;
}

export class BirdBuddySessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BirdBuddySessionError';
  }
}

export class BirdBuddySessionController {
  private active?: ActiveSession;
  private startPromise?: Promise<string>;
  private startingFeederId?: string;
  private keepaliveTimer?: ReturnType<typeof setInterval>;
  private keepaliveMisses = 0;
  private retryAfter = 0;
  private startGeneration = 0;
  private readonly lostListeners = new Set<(feederId: string) => void>();
  private readonly request: BirdBuddyFetch;
  private readonly pollIntervalMs: number;
  private readonly keepaliveIntervalMs: number;
  private readonly warmupTimeoutMs: number;
  private readonly warmupPollIntervalMs: number;
  private readonly recoveryCooldownMs: number;

  constructor(
    email: string,
    password: string,
    private readonly options: SessionControllerOptions = {},
    readonly client = new BirdBuddyClient(email, password, options.request),
  ) {
    this.request = options.request ?? fetch as BirdBuddyFetch;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.keepaliveIntervalMs =
      options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;
    this.warmupTimeoutMs = options.warmupTimeoutMs ?? WARMUP_TIMEOUT_MS;
    this.warmupPollIntervalMs =
      options.warmupPollIntervalMs ?? WARMUP_POLL_INTERVAL_MS;
    this.recoveryCooldownMs =
      options.recoveryCooldownMs ?? DEFAULT_RECOVERY_COOLDOWN_MS;
  }

  async discoverFeeders() {
    return this.client.discoverFeeders();
  }

  isActive(feederId: string): boolean {
    return this.active?.feederId === feederId;
  }

  hasPendingStart(feederId: string): boolean {
    return this.startPromise !== undefined
      && this.startingFeederId === feederId;
  }

  getRecoveryWaitMs(): number {
    return Math.max(0, this.retryAfter - Date.now());
  }

  addLostListener(listener: (feederId: string) => void): () => void {
    this.lostListeners.add(listener);
    return () => this.lostListeners.delete(listener);
  }

  async start(feederId: string): Promise<string> {
    const generation = this.startGeneration;
    if (Date.now() < this.retryAfter) {
      if (this.startPromise && this.startingFeederId === feederId)
        return this.startPromise;

      const waitMs = this.retryAfter - Date.now();
      this.startingFeederId = feederId;
      const pending = delay(waitMs).then(() =>
        this.startNewSession(feederId, true, generation));
      this.startPromise = pending;
      try {
        return await pending;
      } finally {
        if (this.startPromise === pending) {
          this.startPromise = undefined;
          this.startingFeederId = undefined;
        }
      }
    }

    if (this.active?.feederId === feederId) {
      const refreshed = await this.client.watchingStartCheck(feederId);
      const freshUrl = refreshed.watching?.streamUrl;
      if (freshUrl) {
        this.active.streamUrl = freshUrl;
        return freshUrl;
      }

      this.cancelKeepalive();
      this.active = undefined;
      await this.resetRemoteSession();
      await this.waitForRecovery();
      return this.startNewSession(feederId, false, generation);
    }

    if (this.active) {
      throw new BirdBuddySessionError(
        'Another Bird Buddy feeder is already streaming on this account.',
      );
    }

    if (this.startPromise)
      if (this.startingFeederId === feederId) {
        return this.startPromise;
      } else {
        throw new BirdBuddySessionError(
          'Another Bird Buddy feeder is already waking up.',
        );
      }

    this.startingFeederId = feederId;
    const pending = this.startNewSession(feederId, true, generation);
    this.startPromise = pending;
    try {
      return await pending;
    } finally {
      if (this.startPromise === pending) {
        this.startPromise = undefined;
        this.startingFeederId = undefined;
      }
    }
  }

  async stop(feederId?: string): Promise<string[]> {
    if (
      this.startPromise
      && (!feederId || this.startingFeederId === feederId)
    ) {
      const pendingStart = this.startPromise;
      try {
        await pendingStart;
      } catch {
        return [];
      }
      if (this.startPromise === pendingStart) {
        this.startPromise = undefined;
        this.startingFeederId = undefined;
      }
      return this.stop(feederId);
    }

    if (
      !this.active
      || (feederId && this.active.feederId !== feederId)
    ) {
      return [];
    }

    this.cancelKeepalive();
    const ownedSession = this.active;
    this.active = undefined;

    try {
      const images = await this.client.stopWatching();
      await this.client.coolDown();
      this.startRecoveryCooldown();
      return images;
    } catch (error) {
      try {
        await this.client.coolDown();
      } catch {
        // The keepalive is already cancelled, so the server session will expire.
      }
      this.startRecoveryCooldown();
      throw new BirdBuddySessionError(
        `Could not cleanly stop ${ownedSession.feederId}: ${safeError(error)}`,
      );
    }
  }

  async resetSession(
    _feederId: string,
    cancelPendingStart = true,
  ): Promise<string[]> {
    if (cancelPendingStart) {
      this.startGeneration += 1;
      this.startPromise = undefined;
      this.startingFeederId = undefined;
    }
    this.cancelKeepalive();
    this.active = undefined;
    try {
      const images = await this.client.stopWatching();
      this.retryAfter = 0;
      return images;
    } catch {
      this.startRecoveryCooldown();
      return [];
    }
  }

  dispose(): void {
    this.cancelKeepalive();
  }

  private async startNewSession(
    feederId: string,
    recoverWithoutUrl: boolean,
    generation: number,
  ): Promise<string> {
    this.assertStartGeneration(generation);
    const feederState = await this.client.feederState(feederId);
    this.assertStartGeneration(generation);
    if (feederState && NON_STREAMABLE_FEEDER_STATES.has(feederState)) {
      const description = feederState === 'DEEP_SLEEP'
        ? 'asleep'
        : feederState.toLowerCase().replaceAll('_', ' ');
      throw new BirdBuddySessionError(
        `The Bird Buddy feeder is ${description} (${feederState}) and cannot `
        + 'start live video right now.',
      );
    }

    const timeoutSeconds = this.options.startTimeoutSeconds ?? 90;
    const deadline = Date.now() + timeoutSeconds * 1000;
    const variablesFeederId = feederId;
    let result = await this.client.watchingStart(variablesFeederId);
    this.assertStartGeneration(generation);
    let activeWithoutUrl = 0;

    while (true) {
      if (
        result.__typename === 'WatchingActiveResult'
        && result.watching?.streamUrl
      ) {
        const streamUrl = result.watching.streamUrl;
        this.active = {
          feederId,
          streamUrl,
        };
        this.startKeepalive();
        await this.waitForPlaylist(streamUrl);
        this.assertStartGeneration(generation);
        return streamUrl;
      }

      if (result.__typename === 'WatchingActiveResult') {
        activeWithoutUrl += 1;
        if (activeWithoutUrl >= ACTIVE_WITHOUT_URL_LIMIT) {
          if (recoverWithoutUrl) {
            await this.resetRemoteSession();
            await this.waitForRecovery();
            return this.startNewSession(feederId, false, generation);
          }
          throw new BirdBuddySessionError(
            'Bird Buddy reports an active session without a stream URL. '
            + 'Close the Bird Buddy app or other viewer and try again.',
          );
        }
      }

      if (result.__typename === 'WatchingFailedResult') {
        if (result.failedReason === 'UNSPECIFIED') {
          if (recoverWithoutUrl) {
            await this.resetRemoteSession();
          }
          if (recoverWithoutUrl) {
            await this.waitForRecovery();
            return this.startNewSession(feederId, false, generation);
          }
        }
        try {
          await this.client.coolDown();
        } catch {
          // The refusal remains actionable even if cooldown reporting fails.
        }
        throw new BirdBuddySessionError(
          result.failedReason
            ? `Bird Buddy refused the stream: ${result.failedReason}.`
            : 'Bird Buddy refused the stream.',
        );
      }

      if (Date.now() >= deadline) {
        throw new BirdBuddySessionError(
          `Bird Buddy did not provide a stream within ${timeoutSeconds} seconds.`,
        );
      }

      await delay(this.pollIntervalMs);
      result = await this.client.watchingStartCheck(variablesFeederId);
      this.assertStartGeneration(generation);
    }
  }

  private async resetRemoteSession(): Promise<void> {
    await this.resetSession('', false);
  }

  private assertStartGeneration(generation: number): void {
    if (generation !== this.startGeneration) {
      throw new BirdBuddySessionError(
        'The Bird Buddy stream start was cancelled.',
      );
    }
  }

  private startRecoveryCooldown(): void {
    this.retryAfter = Date.now() + this.recoveryCooldownMs;
  }

  private async waitForRecovery(): Promise<void> {
    const waitMs = Math.max(0, this.retryAfter - Date.now());
    if (waitMs)
      await delay(waitMs);
  }

  private startKeepalive(): void {
    if (this.keepaliveTimer)
      return;

    this.keepaliveTimer = setInterval(() => {
      void this.keepalive();
    }, this.keepaliveIntervalMs);
    this.keepaliveTimer.unref?.();
  }

  private cancelKeepalive(): void {
    if (!this.keepaliveTimer)
      return;
    clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = undefined;
  }

  private async keepalive(): Promise<void> {
    if (!this.active)
      return;

    try {
      const state = await this.client.keepWatching();
      if (!state) {
        this.keepaliveMisses += 1;
        if (this.keepaliveMisses < KEEPALIVE_MISSES_BEFORE_LOST)
          return;
        this.sessionLost();
        return;
      }

      this.keepaliveMisses = 0;
      if (state !== 'ACTIVE')
        this.sessionLost();
    } catch {
      this.sessionLost();
    }
  }

  private sessionLost(): void {
    const feederId = this.active?.feederId;
    this.cancelKeepalive();
    this.active = undefined;
    this.keepaliveMisses = 0;
    if (feederId) {
      for (const listener of this.lostListeners)
        listener(feederId);
    }
  }

  private async waitForPlaylist(masterUrl: string): Promise<void> {
    let childUrl: string | undefined;
    const deadline = Date.now() + this.warmupTimeoutMs;

    while (Date.now() < deadline) {
      try {
        if (!childUrl) {
          const master = await this.fetchPlaylist(masterUrl);
          if (countSegments(master) >= WARMUP_MIN_SEGMENTS)
            return;
          const variant = firstVariant(master);
          if (!variant)
            return;
          childUrl = new URL(variant, masterUrl).toString();
        }

        const playlist = await this.fetchPlaylist(childUrl);
        if (countSegments(playlist) >= WARMUP_MIN_SEGMENTS)
          return;
      } catch {
        // The playlist can be briefly unavailable while the feeder wakes.
      }

      await delay(this.warmupPollIntervalMs);
    }
  }

  private async fetchPlaylist(url: string): Promise<string> {
    const response = await this.request(url);
    if (!response.ok)
      throw new Error(`Playlist returned HTTP ${response.status}.`);
    return response.text();
  }
}

function countSegments(playlist: string): number {
  return playlist
    .split('\n')
    .filter(line => {
      const value = line.trim();
      return value.length > 0 && !value.startsWith('#');
    })
    .length;
}

function firstVariant(playlist: string): string | undefined {
  const lines = playlist.split('\n').map(line => line.trim());
  for (let index = 0; index < lines.length - 1; index += 1) {
    if (lines[index].startsWith('#EXT-X-STREAM-INF') && lines[index + 1])
      return lines[index + 1];
  }
  return undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}
