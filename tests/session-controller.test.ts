import { afterEach, describe, expect, it } from 'vitest';
import {
  BirdBuddyFetch,
  WATCHING_KEEP,
  WATCHING_STOP,
} from '../src/birdbuddy-client';
import { BirdBuddySessionController } from '../src/session-controller';

const controllers: BirdBuddySessionController[] = [];

afterEach(() => {
  for (const controller of controllers)
    controller.dispose();
  controllers.length = 0;
});

describe('BirdBuddySessionController', () => {
  it('uses Bird Buddy watching fragments for stop and keepalive', () => {
    expect(WATCHING_KEEP).toContain('...WatchingFields');
    expect(WATCHING_STOP).toContain('...WatchingFields');
    expect(WATCHING_STOP).toContain('fragment WatchingFields on Watching');
  });

  it('does not wake a feeder that is in deep sleep', async () => {
    const { request, operations } = createDeepSleepFakeBirdBuddy();
    const controller = trackedController(request);

    await expect(controller.start('feeder-1')).rejects.toThrow(
      'feeder is asleep (DEEP_SLEEP)',
    );
    expect(operations).not.toContain('start');
  });

  it('shares one wake request between concurrent viewers', async () => {
    const { request, operations } = createFakeBirdBuddy();
    const controller = trackedController(request);

    const [first, second] = await Promise.all([
      controller.start('feeder-1'),
      controller.start('feeder-1'),
    ]);

    expect(first).toBe('https://stream.example/master.m3u8');
    expect(second).toBe(first);
    expect(operations.filter(operation => operation === 'start')).toHaveLength(1);
    expect(operations.filter(operation => operation === 'check')).toHaveLength(0);
  });

  it('does not replace another feeder or the mobile app session', async () => {
    const { request, operations } = createFakeBirdBuddy();
    const controller = trackedController(request);
    await controller.start('feeder-1');

    await expect(controller.start('feeder-2')).rejects.toThrow(
      'Another Bird Buddy feeder is already streaming',
    );
    expect(operations).not.toContain('stop');
  });

  it('stops and cools down an owned session', async () => {
    const { request, operations } = createFakeBirdBuddy();
    const controller = trackedController(request);
    await controller.start('feeder-1');
    await controller.stop('feeder-1');

    expect(operations).toContain('stop');
    expect(operations).toContain('cooldown');
    expect(controller.isActive('feeder-1')).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 20));
    await expect(controller.start('feeder-1')).resolves.toBe(
      'https://stream.example/master.m3u8',
    );
  });

  it('stops a session whose wake was requested before it became active', async () => {
    const { request, operations } = createDelayedFakeBirdBuddy();
    const controller = trackedController(request);
    const starting = controller.start('feeder-1');
    await new Promise(resolve => setTimeout(resolve, 5));
    const stopping = controller.stop('feeder-1');

    await expect(starting).resolves.toBe(
      'https://stream.example/master.m3u8',
    );
    await stopping;

    expect(operations).toContain('stop');
    expect(controller.isActive('feeder-1')).toBe(false);
  });

  it('cancels a pending wake when the remote session is reset', async () => {
    const { request, operations } = createDelayedFakeBirdBuddy();
    const controller = trackedController(request);
    const starting = controller.start('feeder-1');
    await new Promise(resolve => setTimeout(resolve, 5));

    await controller.resetSession('feeder-1');
    await expect(starting).rejects.toThrow('start was cancelled');

    expect(operations).toContain('stop');
    expect(controller.isActive('feeder-1')).toBe(false);
  });

  it('force-resets a remote session with no local session record', async () => {
    const { request, operations } = createFakeBirdBuddy();
    const controller = trackedController(request);

    await controller.resetSession('feeder-1');

    expect(operations).toContain('stop');
    expect(controller.isActive('feeder-1')).toBe(false);
  });

  it('treats reset of an already-closed session as idempotent', async () => {
    const request: BirdBuddyFetch = async (input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (body?.query?.includes('emailSignIn')) {
        return jsonResponse({
          data: {
            authEmailSignIn: {
              __typename: 'Auth',
              accessToken: 'access',
              refreshToken: 'refresh',
            },
          },
        });
      }
      if (body?.query?.includes('watchingActiveStop')) {
        return jsonResponse({
          errors: [{ extensions: { code: 'NO_ACTIVE_SESSION' } }],
        });
      }
      throw new Error('Unexpected request');
    };
    const controller = trackedController(request);

    await expect(controller.resetSession('feeder-1')).resolves.toEqual([]);
  });

  it('clears a stale session once and waits before retrying', async () => {
    const { request, operations } = createStaleThenActiveFakeBirdBuddy();
    const controller = trackedController(request);

    await expect(controller.start('feeder-1')).resolves.toBe(
      'https://stream.example/master.m3u8',
    );
    expect(operations.filter(operation => operation === 'stop')).toHaveLength(1);
    expect(operations.filter(operation => operation === 'start')).toHaveLength(2);
  });

  it('refreshes a stale local stream URL before returning it', async () => {
    const { request, operations } = createExpiredUrlFakeBirdBuddy();
    const controller = trackedController(request);
    await controller.start('feeder-1');

    await expect(controller.start('feeder-1')).resolves.toBe(
      'https://stream.example/fresh.m3u8',
    );
    expect(operations.filter(operation => operation === 'stop')).toHaveLength(0);
    expect(operations.filter(operation => operation === 'start')).toHaveLength(1);
  });

  it('retries immediately after successfully resetting a refusal', async () => {
    const { request, operations } = createRefusedFakeBirdBuddy();
    const controller = trackedController(request);

    const retry = controller.start('feeder-1');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(operations.filter(operation => operation === 'start')).toHaveLength(2);
    await expect(retry).resolves.toBe(
      'https://stream.example/master.m3u8',
    );
    expect(operations.filter(operation => operation === 'start')).toHaveLength(2);
    expect(operations).toContain('stop');
  });

  it('reports invalid credentials without exposing the password', async () => {
    const password = 'never-show-this-password';
    const request: BirdBuddyFetch = async () => jsonResponse({
      data: {
        authEmailSignIn: {
          __typename: 'Problem',
          items: [{ field: 'password', kind: 'INVALID' }],
        },
      },
    });
    const controller = trackedController(request, password);

    await expect(controller.discoverFeeders()).rejects.toThrow(
      'Bird Buddy rejected',
    );
    await expect(controller.discoverFeeders()).rejects.not.toThrow(password);
  });
});

function trackedController(
  request: BirdBuddyFetch,
  password = 'secret',
): BirdBuddySessionController {
  const controller = new BirdBuddySessionController(
    'user@example.com',
    password,
    {
      request,
      startTimeoutSeconds: 1,
      pollIntervalMs: 0,
      keepaliveIntervalMs: 60_000,
      warmupTimeoutMs: 100,
      warmupPollIntervalMs: 0,
      recoveryCooldownMs: 100,
    },
  );
  controllers.push(controller);
  return controller;
}

function createFakeBirdBuddy() {
  const operations: string[] = [];
  const request: BirdBuddyFetch = async (input, init) => {
    if (String(input).endsWith('.m3u8')) {
      if (String(input).includes('master')) {
        return new Response([
          '#EXTM3U',
          '#EXT-X-STREAM-INF:BANDWIDTH=1000',
          'child.m3u8',
        ].join('\n'));
      }

      return new Response([
        '#EXTM3U',
        '#EXTINF:1,',
        '1.ts',
        '#EXTINF:1,',
        '2.ts',
        '#EXTINF:1,',
        '3.ts',
      ].join('\n'));
    }

    const body = JSON.parse(String(init?.body)) as {
      query: string;
    };
    if (body.query.includes('emailSignIn')) {
      operations.push('login');
      return jsonResponse({
        data: {
          authEmailSignIn: {
            __typename: 'Auth',
            accessToken: 'access',
            refreshToken: 'refresh',
          },
        },
      });
    }
    if (body.query.trimStart().startsWith('query me')) {
      return jsonResponse({
        data: {
          me: {
            feeders: [
              {
                id: 'feeder-1',
                name: 'Bird Buddy',
                state: 'READY_TO_STREAM',
              },
            ],
          },
        },
      });
    }
    if (body.query.includes('watchingStartV2')) {
      operations.push('start');
      return jsonResponse({
        data: {
          watchingStartV2: activeResult(),
        },
      });
    }
    if (body.query.includes('watchingStartCheck')) {
      operations.push('check');
      return jsonResponse({
        data: {
          watchingStartCheck: activeResult(),
        },
      });
    }
    if (body.query.includes('watchingActiveKeep')) {
      operations.push('keepalive');
      return jsonResponse({
        data: {
          watchingActiveKeep: { state: 'ACTIVE' },
        },
      });
    }
    if (body.query.includes('watchingActiveStop')) {
      operations.push('stop');
      return jsonResponse({
        data: {
          watchingActiveStop: { imageUrls: [] },
        },
      });
    }
    if (body.query.includes('watchingCooldown')) {
      operations.push('cooldown');
      return jsonResponse({
        data: {
          watchingCooldown: { __typename: 'Success', success: true },
        },
      });
    }

    throw new Error(`Unexpected request: ${body.query.split('\n')[1]}`);
  };
  return { request, operations };
}

function createRefusedFakeBirdBuddy() {
  const fake = createFakeBirdBuddy();
  const operations = fake.operations;
  let starts = 0;
  const request: BirdBuddyFetch = async (input, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (body?.query?.includes('watchingStartV2')) {
      starts += 1;
      operations.push('start');
      if (starts > 1) {
        return jsonResponse({
          data: {
            watchingStartV2: activeResult(),
          },
        });
      }

      return jsonResponse({
        data: {
          watchingStartV2: {
            __typename: 'WatchingFailedResult',
            failedReason: 'UNSPECIFIED',
          },
        },
      });
    }
    return fake.request(input, init);
  };
  return { request, operations };
}

function createDeepSleepFakeBirdBuddy() {
  const fake = createFakeBirdBuddy();
  const operations = fake.operations;
  const request: BirdBuddyFetch = async (input, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (body?.query?.trimStart().startsWith('query me')) {
      return jsonResponse({
        data: {
          me: {
            feeders: [
              {
                id: 'feeder-1',
                name: 'Bird Buddy',
                state: 'DEEP_SLEEP',
              },
            ],
          },
        },
      });
    }
    return fake.request(input, init);
  };
  return { request, operations };
}

function createDelayedFakeBirdBuddy() {
  const fake = createFakeBirdBuddy();
  const request: BirdBuddyFetch = async (input, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (body?.query?.includes('watchingStartV2'))
      await new Promise(resolve => setTimeout(resolve, 15));
    return fake.request(input, init);
  };
  return { request, operations: fake.operations };
}

function createStaleThenActiveFakeBirdBuddy() {
  const fake = createFakeBirdBuddy();
  const operations = fake.operations;
  let starts = 0;
  const request: BirdBuddyFetch = async (input, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (body?.query?.includes('watchingStartV2')) {
      starts += 1;
      operations.push('start');
      return jsonResponse({
        data: {
          watchingStartV2: starts === 1
            ? activeWithoutUrlResult()
            : activeResult(),
        },
      });
    }
    if (body?.query?.includes('watchingStartCheck')) {
      operations.push('check');
      return jsonResponse({
        data: {
          watchingStartCheck: activeWithoutUrlResult(),
        },
      });
    }
    return fake.request(input, init);
  };
  return { request, operations };
}

function createExpiredUrlFakeBirdBuddy() {
  const fake = createFakeBirdBuddy();
  const operations = fake.operations;
  let starts = 0;
  const request: BirdBuddyFetch = async (input, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (body?.query?.includes('watchingStartV2')) {
      starts += 1;
      operations.push('start');
      return jsonResponse({
        data: {
          watchingStartV2: activeResult(),
        },
      });
    }
    if (body?.query?.includes('watchingStartCheck')) {
      operations.push('check');
      return jsonResponse({
        data: {
          watchingStartCheck: activeResult(
            'https://stream.example/fresh.m3u8',
          ),
        },
      });
    }
    if (String(input).includes('fresh.m3u8')) {
      return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nchild.m3u8');
    }
    return fake.request(input, init);
  };
  return { request, operations };
}

function activeWithoutUrlResult() {
  return {
    __typename: 'WatchingActiveResult',
    watching: {
      id: 'watching-1',
      state: 'ACTIVE',
    },
  };
}

function activeResult(
  streamUrl = 'https://stream.example/master.m3u8',
) {
  return {
    __typename: 'WatchingActiveResult',
    watching: {
      id: 'watching-1',
      state: 'ACTIVE',
      streamUrl,
    },
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
  });
}
