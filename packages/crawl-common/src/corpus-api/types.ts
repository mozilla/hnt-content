import type { JWK, JWKParameters } from 'jose';
import type { CorpusItem } from '../types/messages.js';

/** Options for configuring the Corpus Admin API client. */
export interface CorpusApiClientOptions {
  /**
   * Admin API GraphQL endpoint (e.g.
   * 'https://admin-api.getpocket.com/').
   */
  endpoint: string;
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
 * ApprovedCorpusItem fields selected by the section-items read query.
 * These mirror the Corpus Admin API and map to our CorpusItem with the
 * camelCase to snake_case renames done in the client.
 */
export interface ApiApprovedCorpusItem {
  externalId: string;
  url: string;
  title: string;
  excerpt: string;
  authors: Array<{ name: string }>;
  status: string;
  language: string;
  publisher: string;
  imageUrl: string;
  topic: string;
  isTimeSensitive: boolean;
}

/** A section returned by getSectionsWithSectionItems. */
export interface ApiSection {
  // Computed liveness: SCHEDULED, DISABLED, LIVE, or EXPIRED. The admin
  // query returns non-live sections too (unlike the public query, which
  // date-filters), so only LIVE sections are kept.
  status: string;
  // Editors turn this on per section in the Curation Admin Tools.
  autoUpdateMetadata: boolean;
  sectionItems: Array<{ approvedItem: ApiApprovedCorpusItem }>;
}

/**
 * Custom type that includes everything on the JWK type and overrides its kid field
 * to be required. JWK inherits kid field from JWKParameters type.
 */
export type JwkWithKid = JWK & Required<Pick<JWKParameters, 'kid'>>;
