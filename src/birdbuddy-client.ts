const GRAPHQL_URL = 'https://graphql.app-api.prod.aws.mybirdbuddy.com/graphql';

const SIGN_IN = `
mutation emailSignIn($emailSignInInput: EmailSignInInput!) {
  authEmailSignIn(emailSignInInput: $emailSignInInput) {
    ... on Auth {
      accessToken
      refreshToken
      me {
        feeders {
          ... on FeederForPrivate {
            id
            name
            state
            supportsWebRTC
            __typename
          }
          __typename
        }
        __typename
      }
      __typename
    }
    ... on Problem {
      items { field kind __typename }
      __typename
    }
    __typename
  }
}
`;

const REFRESH_TOKEN = `
mutation authRefreshToken($refreshTokenInput: RefreshTokenInput!) {
  authRefreshToken(refreshTokenInput: $refreshTokenInput) {
    accessToken
    refreshToken
    __typename
  }
}
`;

const ME = `
query me {
  me {
    feeders {
      ... on FeederForPrivate {
        id
        name
        state
        supportsWebRTC
        __typename
      }
      __typename
    }
    __typename
  }
}
`;

export const WATCHING_START = `
mutation watchingStart($startWatchingInput: StartWatchingInput!) {
  watchingStartV2(startWatchingInput: $startWatchingInput) {
${watchingResultSelection()}
  }
}
`;

export const WATCHING_START_CHECK = `
mutation watchingStartCheck($startWatchingInput: StartWatchingInput!) {
  watchingStartCheck(startWatchingInput: $startWatchingInput) {
${watchingResultSelection()}
  }
}
`;

export const WATCHING_KEEP = `
mutation watchingActiveKeep {
  watchingActiveKeep {
    ...WatchingFields
    __typename
  }
}
fragment WatchingFields on Watching {
  id
  state
  __typename
}
`;

export const WATCHING_STOP = `
mutation watchingActiveStop {
  watchingActiveStop {
    ...WatchingFields
    imageUrls
    __typename
  }
}
fragment WatchingFields on Watching {
  id
  state
  __typename
}
`;

export const WATCHING_COOLDOWN = `
mutation watchingCooldown {
  watchingCooldown {
    ... on Success { success }
    ... on Problem { items { field kind __typename } }
    __typename
  }
}
`;

interface GraphQLError {
  message?: string;
  extensions?: {
    code?: string;
  };
}

interface GraphQLResponse<T> {
  data?: T;
  errors?: GraphQLError[];
}

interface AuthResult {
  __typename: string;
  accessToken?: string;
  refreshToken?: string;
  me?: {
    feeders?: BirdBuddyFeeder[];
  };
}

interface FeederResponse {
  me?: {
    feeders?: BirdBuddyFeeder[];
  };
}

export interface BirdBuddyFeeder {
  id: string;
  name: string;
  state?: string;
  supportsWebRTC?: boolean;
  __typename?: string;
}

interface WatchingResult {
  __typename: string;
  failedReason?: string;
  watching?: {
    id?: string;
    state?: string;
    streamUrl?: string;
  };
}

export class BirdBuddyAuthenticationError extends Error {
  constructor(message = 'Bird Buddy rejected the saved credentials.') {
    super(message);
    this.name = 'BirdBuddyAuthenticationError';
  }
}

export class BirdBuddyGraphQLError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'BirdBuddyGraphQLError';
  }
}

export type BirdBuddyFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export class BirdBuddyClient {
  private accessToken?: string;
  private refreshToken?: string;
  private loginPromise?: Promise<void>;

  constructor(
    private readonly email: string,
    private readonly password: string,
    private readonly request = fetch as BirdBuddyFetch,
  ) {}

  async discoverFeeders(): Promise<BirdBuddyFeeder[]> {
    const data = await this.requestGraphQL<FeederResponse>(ME);
    return data.me?.feeders?.filter(feeder => feeder.id && feeder.name) ?? [];
  }

  async feederState(feederId: string): Promise<string | undefined> {
    const feeders = await this.discoverFeeders();
    return feeders.find(feeder => feeder.id === feederId)?.state;
  }

  async watchingStart(feederId: string): Promise<WatchingResult> {
    const data = await this.requestGraphQL<{ watchingStartV2: WatchingResult }>(
      WATCHING_START,
      { startWatchingInput: { feederId } },
    );
    return data.watchingStartV2;
  }

  async watchingStartCheck(feederId: string): Promise<WatchingResult> {
    const data = await this.requestGraphQL<{ watchingStartCheck: WatchingResult }>(
      WATCHING_START_CHECK,
      { startWatchingInput: { feederId } },
    );
    return data.watchingStartCheck;
  }

  async keepWatching(): Promise<string | undefined> {
    const data = await this.requestGraphQL<{
      watchingActiveKeep: { state?: string };
    }>(WATCHING_KEEP);
    return data.watchingActiveKeep?.state;
  }

  async stopWatching(): Promise<string[]> {
    const data = await this.requestGraphQL<{
      watchingActiveStop: { imageUrls?: string[] };
    }>(WATCHING_STOP);
    return data.watchingActiveStop?.imageUrls ?? [];
  }

  async coolDown(): Promise<void> {
    await this.requestGraphQL(WATCHING_COOLDOWN);
  }

  private async authenticate(): Promise<void> {
    if (this.accessToken)
      return;

    if (this.loginPromise)
      return this.loginPromise;

    this.loginPromise = this.refreshToken
      ? this.exchangeRefreshToken()
      : this.signIn();

    try {
      await this.loginPromise;
    } finally {
      this.loginPromise = undefined;
    }
  }

  private async signIn(): Promise<void> {
    const data = await this.postGraphQL<{ authEmailSignIn: AuthResult }>(
      SIGN_IN,
      {
        emailSignInInput: {
          email: this.email,
          password: this.password,
        },
      },
    );
    const auth = data.authEmailSignIn;
    if (auth?.__typename !== 'Auth' || !auth.accessToken || !auth.refreshToken)
      throw new BirdBuddyAuthenticationError();

    this.accessToken = auth.accessToken;
    this.refreshToken = auth.refreshToken;
  }

  private async exchangeRefreshToken(): Promise<void> {
    if (!this.refreshToken)
      throw new BirdBuddyAuthenticationError();

    try {
      const data = await this.postGraphQL<{ authRefreshToken: AuthResult }>(
        REFRESH_TOKEN,
        { refreshTokenInput: { token: this.refreshToken } },
      );
      const auth = data.authRefreshToken;
      if (!auth?.accessToken)
        throw new BirdBuddyAuthenticationError();

      this.accessToken = auth.accessToken;
      this.refreshToken = auth.refreshToken ?? this.refreshToken;
    } catch (error) {
      this.refreshToken = undefined;
      if (error instanceof BirdBuddyAuthenticationError)
        throw error;
      throw new BirdBuddyAuthenticationError(
        'Bird Buddy could not refresh the saved session. Sign in again.',
      );
    }
  }

  private async requestGraphQL<T>(
    query: string,
    variables: Record<string, unknown> = {},
    retryExpired = true,
  ): Promise<T> {
    await this.authenticate();
    try {
      return await this.postGraphQL<T>(query, variables, this.accessToken);
    } catch (error) {
      if (
        retryExpired
        && error instanceof BirdBuddyGraphQLError
        && error.code === 'AUTH_TOKEN_EXPIRED_ERROR'
      ) {
        this.accessToken = undefined;
        await this.authenticate();
        return this.requestGraphQL<T>(query, variables, false);
      }
      throw error;
    }
  }

  private async postGraphQL<T>(
    query: string,
    variables: Record<string, unknown>,
    accessToken?: string,
  ): Promise<T> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Accept-Language': 'en',
    };
    if (accessToken)
      headers.Authorization = `Bearer ${accessToken}`;

    const response = await this.request(GRAPHQL_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query, variables }),
    });

    if (!response.ok)
      throw new Error(`Bird Buddy returned HTTP ${response.status}.`);

    const body = await response.json() as GraphQLResponse<T>;
    if (body.errors?.length) {
      const first = body.errors[0];
      const code = first.extensions?.code;
      throw new BirdBuddyGraphQLError(
        code === 'AUTH_TOKEN_EXPIRED_ERROR'
          ? 'The Bird Buddy session expired.'
          : 'Bird Buddy could not complete the request.',
        code,
      );
    }
    if (!body.data)
      throw new Error('Bird Buddy returned an incomplete response.');

    return body.data;
  }
}

function watchingResultSelection(): string {
  return `
... on WatchingActiveResult {
  watching { id state streamUrl __typename }
  __typename
}
... on WatchingStartInProgressResult {
  watching { id state streamUrl __typename }
  __typename
}
... on WatchingFailedResult {
  failedReason
  watching { id state streamUrl __typename }
  __typename
}
__typename
`;
}
