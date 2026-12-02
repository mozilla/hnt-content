import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { crawlConfig } from 'crawl-common';
import type { CrawlArticleMessage, LiveArticle } from 'crawl-common';

// Declared out here, and typed, so the assertions below can read the
// fields of a published job.
const mocks = vi.hoisted(() => ({
  getScheduledSectionItems: vi.fn<() => Promise<LiveArticle[]>>(),
  publishMessage:
    vi.fn<(topic: string, message: CrawlArticleMessage) => Promise<string>>(),
}));

// Never let a test reach the real Corpus API or the real Pub/Sub. Both
// non-prod endpoints hold shared data, so a job published from here
// would be delivered and extracted for real.
vi.mock('crawl-common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('crawl-common')>()),
  getScheduledSectionItems: mocks.getScheduledSectionItems,
}));

vi.mock('pubsub', () => ({ publishMessage: mocks.publishMessage }));

import config from './config.js';
import { enqueueLiveArticles } from './live-articles.js';
import { pages } from './pages.js';

const CORPUS_ITEM = {
  external_id: 'ext-1',
  title: 'Original Headline',
  excerpt: 'Original excerpt text.',
  authors: [{ name: 'Jane Doe' }],
  status: 'CORPUS' as const,
  language: 'EN' as const,
  publisher: 'Example News',
  image_url: 'https://s3.amazonaws.com/image.jpg',
  topic: 'TECHNOLOGY',
  is_time_sensitive: false,
};

const LIVE_ARTICLE: LiveArticle = {
  url: 'https://example.com/live-1',
  corpus_item: CORPUS_ITEM,
};

/** Build a list of distinct live articles for the batching tests. */
function liveArticles(count: number): LiveArticle[] {
  return Array.from({ length: count }, (_, i) => ({
    url: `https://example.com/live-${i}`,
    corpus_item: { ...CORPUS_ITEM, external_id: `ext-${i}` },
  }));
}

/** Return the URL of every job published so far, in publish order. */
function publishedUrls(): string[] {
  return mocks.publishMessage.mock.calls.map(([, message]) => message.url);
}

beforeEach(() => {
  // Stand in for Pub/Sub accepting a job and handing back its id.
  mocks.publishMessage.mockResolvedValue('message-id');
});

const CONFIGURED_CAP = config.maxLiveArticlesPerTick;

afterEach(() => {
  config.maxLiveArticlesPerTick = CONFIGURED_CAP;
  vi.clearAllMocks();
});

describe('enqueueLiveArticles', () => {
  it('publishes one job for an article scheduled on every surface', async () => {
    mocks.getScheduledSectionItems.mockResolvedValue([LIVE_ARTICLE]);

    expect(await enqueueLiveArticles()).toBe(1);
    const surfaces = new Set(
      pages.flatMap((page) => page.contexts.map((c) => c.surface_id)),
    );
    expect(mocks.getScheduledSectionItems.mock.calls.map(([s]) => s)).toEqual([
      ...surfaces,
    ]);
    expect(mocks.publishMessage).toHaveBeenCalledOnce();
    expect(mocks.publishMessage).toHaveBeenCalledWith(
      crawlConfig.crawlArticlePubSub.topic,
      {
        url: LIVE_ARTICLE.url,
        // A live article has no publisher page, so it is its own source.
        source_url: LIVE_ARTICLE.url,
        crawl_id: expect.any(String),
        enqueued_at: expect.any(String),
        article_refresh_minutes: 15,
        corpus_item: LIVE_ARTICLE.corpus_item,
      },
    );
  });

  it('publishes up to the cap and never the same article twice', async () => {
    config.maxLiveArticlesPerTick = 5;

    mocks.getScheduledSectionItems.mockResolvedValue(
      liveArticles(config.maxLiveArticlesPerTick + 10),
    );

    expect(await enqueueLiveArticles()).toBe(config.maxLiveArticlesPerTick);
    expect(new Set(publishedUrls()).size).toBe(config.maxLiveArticlesPerTick);
  });

  it('publishes all articles when the limit is null', async () => {
    config.maxLiveArticlesPerTick = null;

    mocks.getScheduledSectionItems.mockResolvedValue(liveArticles(10));

    expect(await enqueueLiveArticles()).toBe(10);
    expect(new Set(publishedUrls()).size).toBe(10);
  });

  it('reaches articles beyond the first few over successive runs', async () => {
    mocks.getScheduledSectionItems.mockResolvedValue(liveArticles(10));

    for (let i = 0; i < 20; i++) {
      await enqueueLiveArticles();
    }

    // Every one of the twenty runs would have to draw the same set from
    // ten articles for this to fail, so it asserts the spread without
    // being flaky.
    expect(new Set(publishedUrls()).size).toBeGreaterThan(
      config.maxLiveArticlesPerTick,
    );
  });

  it('enqueues nothing when the cap is zero', async () => {
    config.maxLiveArticlesPerTick = 0;

    expect(await enqueueLiveArticles()).toBe(0);
    expect(mocks.getScheduledSectionItems).not.toHaveBeenCalled();
    expect(mocks.publishMessage).not.toHaveBeenCalled();
  });

  it('publishes nothing for an empty result from the corpus', async () => {
    mocks.getScheduledSectionItems.mockResolvedValue([]);

    expect(await enqueueLiveArticles()).toBe(0);
    expect(mocks.publishMessage).not.toHaveBeenCalled();
  });

  it('publishes despite one surface failing, then rethrows', async () => {
    mocks.getScheduledSectionItems
      .mockResolvedValue([LIVE_ARTICLE])
      .mockRejectedValueOnce(new Error('Corpus API error: 503'));

    // The error reaches the caller so that Sentry records it; main.ts
    // logs it and waits for the next tick rather than exiting.
    await expect(enqueueLiveArticles()).rejects.toThrow(
      'Corpus API error: 503',
    );
    expect(publishedUrls()).toEqual([LIVE_ARTICLE.url]);
  });

  it('reports every surface that fails', async () => {
    mocks.getScheduledSectionItems
      .mockResolvedValue([LIVE_ARTICLE])
      .mockRejectedValueOnce(new Error('Corpus API error: 503'))
      .mockRejectedValueOnce(new Error('Corpus API error: 502'));

    const error = await enqueueLiveArticles().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AggregateError);
    expect(
      (error as AggregateError).errors.map((e: Error) => e.message),
    ).toEqual(['Corpus API error: 503', 'Corpus API error: 502']);
    expect(publishedUrls()).toEqual([LIVE_ARTICLE.url]);
  });
});
