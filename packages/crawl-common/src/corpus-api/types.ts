import type { JWK, JWKParameters } from 'jose';
import type { CorpusItem, LiveArticle } from '../types/messages.js';

/** Options for configuring the Corpus Admin API client. */
export interface CorpusApiClientOptions {
  /**
   * Admin API GraphQL endpoint (e.g.
   * 'https://admin-api.getpocket.com/').
   */
  endpoint: string;
  /**
   * Public API GraphQL endpoint for reads, which need no JWT (e.g.
   * 'https://client-api.getpocket.com').
   */
  publicEndpoint: string;
  /**
   * JWK JSON string containing the RSA private key. Optional here
   * because it arrives from the environment; initialization fails
   * when it is unset.
   */
  jwkJson?: string;
  /** JWT issuer claim. */
  issuer: string;
  /** JWT audience claim. */
  audience: string;
  /**
   * apollographql-client-name header value. Identifies
   * this service in admin-api logs.
   */
  clientName?: string;
  /** apollographql-client-version header value. */
  clientVersion?: string;
}

/** Input for the updateApprovedCorpusItem GraphQL mutation. */
export interface UpdateApprovedCorpusItemInput {
  externalId: string;
  title: string;
  excerpt: string;
  authors: Array<{ name: string; sortOrder: number }>;
  status: 'CORPUS' | 'RECOMMENDATION';
  language: CorpusItem['language'];
  publisher: string;
  imageUrl: string;
  topic: string;
  isTimeSensitive: boolean;
  datePublished?: string;
}

/** Subset of fields returned by the mutation. */
export interface UpdateApprovedCorpusItemResponse {
  externalId: string;
  url: string;
  title: string;
  excerpt: string;
}

/**
 * CorpusItem fields selected by the public sections query. They map to
 * our CorpusItem with the camelCase to snake_case renames done in the
 * client.
 */
export interface ApiCorpusItem {
  // The approved item's externalId.
  id: string;
  url: string;
  title: string;
  excerpt: string;
  authors: Array<{ name: string }>;
  language: string;
  publisher: string;
  imageUrl: string;
  topic: string;
  isTimeSensitive: boolean;
}

/**
 * A section returned by the public getSections query, which only returns
 * active, enabled sections that are live today.
 */
export interface ApiSection {
  externalId: string;
  createSource: 'ML' | 'MANUAL';
  sectionItems: Array<{ corpusItem: ApiCorpusItem }>;
}

/** A live section and the articles scheduled in it. */
export interface LiveSection {
  // Feed id plus locale and experiment suffixes.
  externalId: string;
  articles: LiveArticle[];
}

/**
 * Custom type that includes everything on the JWK type and overrides its kid field
 * to be required. JWK inherits kid field from JWKParameters type.
 */
export type JwkWithKid = JWK & Required<Pick<JWKParameters, 'kid'>>;
