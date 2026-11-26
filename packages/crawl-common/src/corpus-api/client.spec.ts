import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initCorpusApiClient,
  updateApprovedCorpusItem,
  getLiveMlSections,
  CorpusApiError,
} from './client.js';
import {
  TEST_JWK,
  CLIENT_OPTS,
  UPDATE_APPROVED_CORPUS_ITEM_INPUT,
  UPDATE_APPROVED_CORPUS_ITEM_SUCCESS_BODY,
  SCHEDULED_SURFACE_GUID,
  SECTIONS_SUCCESS_BODY,
  mockResponse,
} from './test-helpers.js';

let fetchMock: ReturnType<typeof vi.fn>;

describe('corpus-api client', () => {
  beforeEach(async () => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await initCorpusApiClient(CLIENT_OPTS);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('request', () => {
    it('sends a GraphQL mutation with JWT auth', async () => {
      fetchMock.mockResolvedValueOnce(
        mockResponse(UPDATE_APPROVED_CORPUS_ITEM_SUCCESS_BODY),
      );

      await updateApprovedCorpusItem(UPDATE_APPROVED_CORPUS_ITEM_INPUT);

      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(CLIENT_OPTS.endpoint);
      expect(init.method).toBe('POST');

      const headers = init.headers as Record<string, string>;
      expect(headers['content-type']).toBe('application/json');
      expect(headers.authorization).toMatch(/^Bearer eyJ/);
      expect(headers['apollographql-client-name']).toBe('hnt-content');
    });

    it('sends the mutation variables', async () => {
      fetchMock.mockResolvedValueOnce(
        mockResponse(UPDATE_APPROVED_CORPUS_ITEM_SUCCESS_BODY),
      );

      await updateApprovedCorpusItem(UPDATE_APPROVED_CORPUS_ITEM_INPUT);

      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.variables.data.externalId).toBe(
        UPDATE_APPROVED_CORPUS_ITEM_INPUT.externalId,
      );
      expect(body.variables.data.title).toBe(
        UPDATE_APPROVED_CORPUS_ITEM_INPUT.title,
      );
      expect(body.query).toContain('updateApprovedCorpusItem');
    });
  });

  describe('response', () => {
    it('returns the mutation result on success', async () => {
      fetchMock.mockResolvedValueOnce(
        mockResponse(UPDATE_APPROVED_CORPUS_ITEM_SUCCESS_BODY),
      );

      const result = await updateApprovedCorpusItem(
        UPDATE_APPROVED_CORPUS_ITEM_INPUT,
      );

      const expected =
        UPDATE_APPROVED_CORPUS_ITEM_SUCCESS_BODY.data.updateApprovedCorpusItem;
      expect(result.externalId).toBe(expected.externalId);
      expect(result.title).toBe(expected.title);
    });

    it.each([
      {
        scenario: 'GraphQL errors',
        body: { errors: [{ message: 'Item not found' }] },
        status: 200,
      },
      { scenario: 'null data', body: { data: null }, status: 200 },
      { scenario: '4xx', body: { error: 'bad request' }, status: 400 },
    ])(
      'throws CorpusApiError on $scenario without retrying',
      async ({ body, status }) => {
        fetchMock.mockResolvedValueOnce(mockResponse(body, status));

        await expect(
          updateApprovedCorpusItem(UPDATE_APPROVED_CORPUS_ITEM_INPUT),
        ).rejects.toThrow(CorpusApiError);
        expect(fetchMock).toHaveBeenCalledOnce();
      },
    );
  });

  describe('getLiveMlSections', () => {
    it('sends the sections query to the public API without a JWT', async () => {
      fetchMock.mockResolvedValueOnce(mockResponse(SECTIONS_SUCCESS_BODY));

      await getLiveMlSections(SCHEDULED_SURFACE_GUID);

      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(CLIENT_OPTS.publicEndpoint);
      const body = JSON.parse(init.body as string);
      expect(body.query).toContain('getSections(');
      expect(body.variables.filters.scheduledSurfaceGuid).toBe(
        SCHEDULED_SURFACE_GUID,
      );
      const headers = init.headers as Record<string, string>;
      expect(headers.authorization).toBeUndefined();
    });

    it('returns the ML sections with their items as LiveArticle', async () => {
      fetchMock.mockResolvedValueOnce(mockResponse(SECTIONS_SUCCESS_BODY));

      const result = await getLiveMlSections(SCHEDULED_SURFACE_GUID);

      // The custom section is skipped.
      expect(
        result.map((s) => [s.externalId, s.articles.map((a) => a.url)]),
      ).toEqual([
        ['tech', ['https://example.com/live-1', 'https://example.com/live-2']],
        [
          'sports',
          ['https://example.com/live-1', 'https://example.com/live-3'],
        ],
      ]);
      expect(result[0].articles[0].corpus_item).toMatchObject({
        external_id: 'ext-1',
        title: 'Live One',
        excerpt: 'Excerpt one.',
        authors: [{ name: 'Jane Doe' }],
        status: 'CORPUS',
        language: 'EN',
        publisher: 'Example News',
        image_url: 'https://s3.amazonaws.com/live-1.jpg',
        topic: 'TECHNOLOGY',
        is_time_sensitive: false,
      });
    });

    it('returns an empty list when no sections are scheduled', async () => {
      fetchMock.mockResolvedValueOnce(
        mockResponse({ data: { getSections: [] } }),
      );

      expect(await getLiveMlSections(SCHEDULED_SURFACE_GUID)).toEqual([]);
    });

    it('tolerates a section item with a missing authors array', async () => {
      fetchMock.mockResolvedValueOnce(
        mockResponse({
          data: {
            getSections: [
              {
                externalId: 'tech',
                createSource: 'ML',
                sectionItems: [
                  {
                    corpusItem: {
                      id: 'ext-na',
                      url: 'https://example.com/no-authors',
                      title: 'No Authors',
                      excerpt: 'Missing authors array.',
                      language: 'EN',
                      publisher: 'Example',
                      imageUrl: 'https://s3.amazonaws.com/na.jpg',
                      topic: 'NEWS',
                      isTimeSensitive: false,
                    },
                  },
                ],
              },
            ],
          },
        }),
      );

      const result = await getLiveMlSections(SCHEDULED_SURFACE_GUID);

      expect(result[0].articles[0].corpus_item.authors).toEqual([]);
    });

    it('throws CorpusApiError on a GraphQL error without retrying', async () => {
      fetchMock.mockResolvedValueOnce(
        mockResponse({ errors: [{ message: 'forbidden' }] }),
      );

      await expect(getLiveMlSections(SCHEDULED_SURFACE_GUID)).rejects.toThrow(
        CorpusApiError,
      );
      expect(fetchMock).toHaveBeenCalledOnce();
    });
  });

  describe('jwt', () => {
    it('caches the JWT token across calls', async () => {
      fetchMock
        .mockResolvedValueOnce(
          mockResponse(UPDATE_APPROVED_CORPUS_ITEM_SUCCESS_BODY),
        )
        .mockResolvedValueOnce(
          mockResponse(UPDATE_APPROVED_CORPUS_ITEM_SUCCESS_BODY),
        );

      await updateApprovedCorpusItem(UPDATE_APPROVED_CORPUS_ITEM_INPUT);
      await updateApprovedCorpusItem(UPDATE_APPROVED_CORPUS_ITEM_INPUT);

      // Both calls should use the same token.
      const token1 = (
        fetchMock.mock.calls[0][1].headers as Record<string, string>
      ).authorization;
      const token2 = (
        fetchMock.mock.calls[1][1].headers as Record<string, string>
      ).authorization;
      expect(token1).toBe(token2);
    });

    it('handles the {"keys": [...]} wrapper format', async () => {
      const wrapped = JSON.stringify({
        keys: [JSON.parse(TEST_JWK)],
      });
      await initCorpusApiClient({
        ...CLIENT_OPTS,
        jwkJson: wrapped,
      });
      fetchMock.mockResolvedValueOnce(
        mockResponse(UPDATE_APPROVED_CORPUS_ITEM_SUCCESS_BODY),
      );

      const result = await updateApprovedCorpusItem(
        UPDATE_APPROVED_CORPUS_ITEM_INPUT,
      );

      expect(result.externalId).toBe(
        UPDATE_APPROVED_CORPUS_ITEM_SUCCESS_BODY.data.updateApprovedCorpusItem
          .externalId,
      );
    });

    it('includes kid in the JWT header', async () => {
      fetchMock.mockResolvedValueOnce(
        mockResponse(UPDATE_APPROVED_CORPUS_ITEM_SUCCESS_BODY),
      );

      await updateApprovedCorpusItem(UPDATE_APPROVED_CORPUS_ITEM_INPUT);

      const authHeader = (
        fetchMock.mock.calls[0][1].headers as Record<string, string>
      ).authorization;
      const token = authHeader.replace('Bearer ', '');
      // Decode the JWT header (first segment, base64url).
      const header = JSON.parse(
        Buffer.from(token.split('.')[0], 'base64url').toString(),
      );
      expect(header.alg).toBe('RS256');
      expect(header.kid).toBe('test-kid');
    });
  });

  describe('client identification headers', () => {
    it('sends the configured client name and version', async () => {
      await initCorpusApiClient({
        ...CLIENT_OPTS,
        clientName: 'custom-client',
        clientVersion: '9.9',
      });
      fetchMock.mockResolvedValueOnce(
        mockResponse(UPDATE_APPROVED_CORPUS_ITEM_SUCCESS_BODY),
      );

      await updateApprovedCorpusItem(UPDATE_APPROVED_CORPUS_ITEM_INPUT);

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const headers = init.headers as Record<string, string>;
      expect(headers['apollographql-client-name']).toBe('custom-client');
      expect(headers['apollographql-client-version']).toBe('9.9');
    });

    // Re-initializing without the optional fields must fall back to the
    // defaults rather than retaining the previous call's values.
    it('falls back to the defaults when re-initialized without them', async () => {
      await initCorpusApiClient({
        ...CLIENT_OPTS,
        clientName: 'custom-client',
        clientVersion: '9.9',
      });
      await initCorpusApiClient(CLIENT_OPTS);
      fetchMock.mockResolvedValueOnce(
        mockResponse(UPDATE_APPROVED_CORPUS_ITEM_SUCCESS_BODY),
      );

      await updateApprovedCorpusItem(UPDATE_APPROVED_CORPUS_ITEM_INPUT);

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const headers = init.headers as Record<string, string>;
      expect(headers['apollographql-client-name']).toBe('hnt-content');
      expect(headers['apollographql-client-version']).toBe('1.0');
    });
  });

  describe('jwk parsing', () => {
    it.each([
      {
        scenario: 'the JWK is not set',
        jwkJson: undefined,
        message: 'CORPUS_API_JWK_JSON is not set',
      },
      {
        scenario: 'the keys array is empty',
        jwkJson: JSON.stringify({ keys: [] }),
        message: 'JWK keys array is empty',
      },
      {
        scenario: 'kid is missing',
        jwkJson: JSON.stringify({ kty: 'RSA' }),
        message: 'JWK must include a kid field',
      },
    ])(
      'rejects initialization when $scenario',
      async ({ jwkJson, message }) => {
        await expect(
          initCorpusApiClient({ ...CLIENT_OPTS, jwkJson }),
        ).rejects.toThrow(message);
      },
    );
  });

  // Timers are faked so the exponential backoff resolves instantly.
  describe('retries', () => {
    beforeEach(async () => {
      // Warm the JWT cache under real timers first. Signing is genuinely
      // async, so with the clock already faked the first attempt would
      // still be mid-sign when the timers are advanced, leaving the
      // backoff timer unscheduled and the request hung.
      fetchMock.mockResolvedValueOnce(
        mockResponse(UPDATE_APPROVED_CORPUS_ITEM_SUCCESS_BODY),
      );
      await updateApprovedCorpusItem(UPDATE_APPROVED_CORPUS_ITEM_INPUT);
      fetchMock.mockReset();

      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('retries a 5xx response and returns the eventual success', async () => {
      fetchMock
        .mockResolvedValueOnce(mockResponse({ error: 'bad gateway' }, 502))
        .mockResolvedValueOnce(
          mockResponse(UPDATE_APPROVED_CORPUS_ITEM_SUCCESS_BODY),
        );

      const promise = updateApprovedCorpusItem(
        UPDATE_APPROVED_CORPUS_ITEM_INPUT,
      );
      await vi.runAllTimersAsync();

      const result = await promise;
      expect(result.externalId).toBe(
        UPDATE_APPROVED_CORPUS_ITEM_SUCCESS_BODY.data.updateApprovedCorpusItem
          .externalId,
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('retries a network error and returns the eventual success', async () => {
      fetchMock
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValueOnce(
          mockResponse(UPDATE_APPROVED_CORPUS_ITEM_SUCCESS_BODY),
        );

      const promise = updateApprovedCorpusItem(
        UPDATE_APPROVED_CORPUS_ITEM_INPUT,
      );
      await vi.runAllTimersAsync();

      await expect(promise).resolves.toBeDefined();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    // MAX_RETRIES is 4, so a persistent 5xx costs 5 attempts in total.
    it('gives up after the retry budget and throws the last error', async () => {
      fetchMock.mockResolvedValue(mockResponse({ error: 'unavailable' }, 503));

      const promise = updateApprovedCorpusItem(
        UPDATE_APPROVED_CORPUS_ITEM_INPUT,
      );
      const rejection = expect(promise).rejects.toMatchObject({
        name: 'CorpusApiError',
        statusCode: 503,
      });
      await vi.runAllTimersAsync();
      await rejection;

      expect(fetchMock).toHaveBeenCalledTimes(5);
    });

    it('applies the same retry policy to getLiveMlSections', async () => {
      fetchMock
        .mockResolvedValueOnce(mockResponse({ error: 'oops' }, 500))
        .mockResolvedValueOnce(mockResponse(SECTIONS_SUCCESS_BODY));

      const promise = getLiveMlSections(SCHEDULED_SURFACE_GUID);
      await vi.runAllTimersAsync();

      expect(await promise).toHaveLength(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });
});
