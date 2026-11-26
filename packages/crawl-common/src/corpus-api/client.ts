import { importJWK, SignJWT } from 'jose';
import type { JWK } from 'jose';
import pRetry from 'p-retry';
import type {
  JwkWithKid,
  ApiCorpusItem,
  ApiSection,
  CorpusApiClientOptions,
  LiveSection,
  UpdateApprovedCorpusItemInput,
  UpdateApprovedCorpusItemResponse,
} from './types.js';
import type { CorpusItem, LiveArticle } from '../types/messages.js';
import crawlConfig from '../config.js';

// JWT configuration matching content-ml-services
// admin_backend.py.
const JWT_TTL_SECONDS = 300;
const JWT_REFRESH_BUFFER = 0.95;
const JWT_USERNAME = 'ML';
const JWT_GROUPS = ['mozilliansorg_pocket_scheduled_surface_curator_full'];

/**
 * How long a cached JWT stays fresh before the next call
 * signs a new one.
 */
export const TOKEN_REFRESH_WINDOW_MS =
  JWT_TTL_SECONDS * JWT_REFRESH_BUFFER * 1000;

// 4 retries (5 attempts total) with exponential backoff.
// With the 30s request timeout, the worst case is about 3
// minutes: five timeouts plus ~2s + ~4s + ~8s + ~16s.
const MAX_RETRIES = 4;
const RETRY_MIN_TIMEOUT_MS = 2_000;

/** Upper bound on retry delay for Corpus API calls. */
export const RETRY_MAX_TIMEOUT_MS = 16_000;

const DEFAULT_CLIENT_NAME = 'hnt-content';
const DEFAULT_CLIENT_VERSION = '1.0';

/**
 * Error thrown when a Corpus Admin API request fails. The message stays
 * free of IDs and response text, so issue titles describe the failure.
 */
export class CorpusApiError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
    readonly graphqlErrors?: string[],
  ) {
    super(message);
    this.name = 'CorpusApiError';
  }
}

// Module-level state.
let endpoint: string | undefined;
let publicEndpoint: string;
let clientName: string;
let clientVersion: string;
let privateKey: CryptoKey | Uint8Array;
let kid: string;

// Cached JWT token.
let cachedToken: string | undefined;
let tokenExpiresAt = 0;

// JWT claim config.
let issuer: string;
let audience: string;

/**
 * Initialize the Corpus Admin API client. Must be called once before
 * any query or mutation. Defaults to the shared crawl config, as the
 * Zyte, Pub/Sub and Redis clients do, so a service that reads its
 * settings from the environment needs no arguments here.
 */
export async function initCorpusApiClient(
  opts: CorpusApiClientOptions = crawlConfig.corpusApi,
): Promise<void> {
  endpoint = opts.endpoint;
  publicEndpoint = opts.publicEndpoint;
  issuer = opts.issuer;
  audience = opts.audience;
  clientName = opts.clientName ?? DEFAULT_CLIENT_NAME;
  clientVersion = opts.clientVersion ?? DEFAULT_CLIENT_VERSION;

  const jwk = parseJwk(opts.jwkJson);
  kid = jwk.kid;
  privateKey = await importJWK(jwk, 'RS256');

  // Reset cached token when re-initialized.
  cachedToken = undefined;
  tokenExpiresAt = 0;
}

/**
 * Parse a JWK JSON string, handling the {"keys": [...]}
 * wrapper format used by some secret stores.
 */
function parseJwk(jwkJson: string | undefined): JwkWithKid {
  if (!jwkJson) {
    throw new Error('CORPUS_API_JWK_JSON is not set');
  }

  const parsed = JSON.parse(jwkJson) as JWK | { keys: JWK[] };
  const jwk =
    'keys' in parsed && Array.isArray(parsed.keys)
      ? parsed.keys[0]
      : (parsed as JWK);
  if (!jwk) {
    throw new Error('JWK keys array is empty');
  }
  if (!jwk.kid) {
    throw new Error('JWK must include a kid field');
  }

  // returning it as this type allows callers to avoid a non-null assertion for kid
  // despite the fact that this function already does so above.
  return { ...jwk, kid: jwk.kid };
}

/** Get a valid JWT, using the cache when possible. */
async function getToken(): Promise<string> {
  const now = Date.now();
  if (cachedToken && now < tokenExpiresAt) {
    return cachedToken;
  }

  cachedToken = await new SignJWT({
    iss: issuer,
    aud: audience,
    name: 'Article Crawler',
    identities: [{ userId: JWT_USERNAME }],
    // Stringified per Cognito convention expected by
    // admin-api JWT validation.
    'custom:groups': JSON.stringify(JWT_GROUPS),
  })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuedAt()
    .setExpirationTime(`${JWT_TTL_SECONDS}s`)
    .sign(privateKey);

  tokenExpiresAt = now + JWT_TTL_SECONDS * JWT_REFRESH_BUFFER * 1_000;
  return cachedToken;
}

/**
 * Execute a GraphQL operation against the Corpus Admin API, or the public
 * API without a JWT, and return its data payload. Retries transient 5xx
 * and network errors with exponential backoff and fails fast on 4xx and
 * GraphQL errors. label names the operation in error messages.
 */
async function graphqlRequest<T>(
  api: 'admin' | 'public',
  query: string,
  variables: Record<string, unknown>,
  label: string,
): Promise<T> {
  if (!endpoint) {
    throw new Error(
      'Corpus API client not initialized. ' +
        'Call initCorpusApiClient() first.',
    );
  }

  const url = api === 'admin' ? endpoint : publicEndpoint;

  return pRetry(
    async () => {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'apollographql-client-name': clientName,
        'apollographql-client-version': clientVersion,
      };
      if (api === 'admin') {
        headers.authorization = `Bearer ${await getToken()}`;
      }
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(30_000),
      });

      if (response.status >= 500) {
        throw new CorpusApiError(
          `Corpus API error: ${response.status} for ${label}`,
          response.status,
        );
      }

      if (response.status >= 400) {
        throw new CorpusApiError(
          `Corpus API client error: ${response.status} for ${label}`,
          response.status,
        );
      }

      const payload = (await response.json()) as {
        data?: T;
        errors?: Array<{ message: string }>;
      };

      if (payload.errors?.length) {
        throw new CorpusApiError(
          `GraphQL errors for ${label}`,
          undefined,
          payload.errors.map((e) => e.message),
        );
      }

      if (payload.data == null) {
        throw new CorpusApiError(`No data returned for ${label}`);
      }

      return payload.data;
    },
    {
      retries: MAX_RETRIES,
      minTimeout: RETRY_MIN_TIMEOUT_MS,
      maxTimeout: RETRY_MAX_TIMEOUT_MS,
      factor: 2,
      shouldRetry({ error }) {
        // Only retry server errors and network failures.
        if (error instanceof CorpusApiError) {
          return error.statusCode != null && error.statusCode >= 500;
        }
        return true; // Network errors.
      },
    },
  );
}

const UPDATE_MUTATION = `
  mutation UpdateApprovedCorpusItem(
    $data: UpdateApprovedCorpusItemInput!
  ) {
    updateApprovedCorpusItem(data: $data) {
      externalId
      url
      title
      excerpt
    }
  }
`;

/**
 * Call the updateApprovedCorpusItem GraphQL mutation.
 * Retries transient HTTP errors (5xx, network) with
 * exponential backoff.
 */
export async function updateApprovedCorpusItem(
  input: UpdateApprovedCorpusItemInput,
): Promise<UpdateApprovedCorpusItemResponse> {
  const data = await graphqlRequest<{
    updateApprovedCorpusItem?: UpdateApprovedCorpusItemResponse;
  }>('admin', UPDATE_MUTATION, { data: input }, 'updateApprovedCorpusItem');

  if (!data.updateApprovedCorpusItem) {
    throw new CorpusApiError('No data returned for updateApprovedCorpusItem');
  }
  return data.updateApprovedCorpusItem;
}

const SECTIONS_QUERY = `
  query GetSections($filters: SectionFilters!) {
    getSections(filters: $filters) {
      externalId
      createSource
      sectionItems {
        corpusItem {
          id
          url
          title
          excerpt
          authors {
            name
          }
          language
          publisher
          imageUrl
          topic
          isTimeSensitive
        }
      }
    }
  }
`;

/**
 * Fetch the live ML sections of a New Tab surface, such as
 * 'NEW_TAB_EN_US', with their items as LiveArticle. Reads the public API,
 * so these are the sections New Tab serves.
 */
export async function getLiveMlSections(
  scheduledSurfaceGuid: string,
): Promise<LiveSection[]> {
  const data = await graphqlRequest<{ getSections?: ApiSection[] }>(
    'public',
    SECTIONS_QUERY,
    { filters: { scheduledSurfaceGuid } },
    'getSections',
  );

  return (data.getSections ?? [])
    .filter((section) => section.createSource === 'ML')
    .map((section) => ({
      externalId: section.externalId,
      articles: section.sectionItems.map(({ corpusItem }) =>
        toLiveArticle(corpusItem),
      ),
    }));
}

/** Map a public CorpusItem to the scheduler's LiveArticle shape. */
function toLiveArticle(item: ApiCorpusItem): LiveArticle {
  return {
    url: item.url,
    corpus_item: {
      external_id: item.id,
      title: item.title,
      excerpt: item.excerpt,
      // Tolerate a missing authors array: this mapping runs before
      // validateLiveArticle can drop a malformed item, and an unguarded
      // throw here would crash-loop the agent at startup.
      authors: (item.authors ?? []).map((a) => ({ name: a.name })),
      // The public API omits status. We no longer distinguish corpus from
      // recommendation items, so the update writes CORPUS.
      status: 'CORPUS',
      language: item.language as CorpusItem['language'],
      publisher: item.publisher,
      image_url: item.imageUrl,
      topic: item.topic,
      is_time_sensitive: item.isTimeSensitive,
    },
  };
}
