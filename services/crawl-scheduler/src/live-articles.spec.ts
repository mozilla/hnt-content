import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { crawlConfig } from 'crawl-common';
import type {
  CrawlArticleMessage,
  LiveArticle,
  LiveSection,
} from 'crawl-common';

// Declared out here, and typed, so the assertions below can read the
// fields of a published job.
const mocks = vi.hoisted(() => ({
  getLiveMlSections: vi.fn<(surface: string) => Promise<LiveSection[]>>(),
  publishMessage:
    vi.fn<(topic: string, message: CrawlArticleMessage) => Promise<string>>(),
}));

// Never let a test reach the real Corpus API or the real Pub/Sub. Both
// non-prod endpoints hold shared data, so a job published from here
// would be delivered and extracted for real.
vi.mock('crawl-common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('crawl-common')>()),
  getLiveMlSections: mocks.getLiveMlSections,
}));

vi.mock('pubsub', () => ({ publishMessage: mocks.publishMessage }));

import config from './config.js';
import { autoUpdatesHeadlines, enqueueLiveArticles } from './live-articles.js';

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

/** Put articles in a section that auto-updates headlines everywhere. */
function inSports(articles: LiveArticle[]): LiveSection[] {
  return [{ externalId: 'sports', articles }];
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
  it('publishes one crawl-article job per live article', async () => {
    mocks.getLiveMlSections.mockResolvedValue(inSports([LIVE_ARTICLE]));

    expect(await enqueueLiveArticles()).toBe(1);
    // Each surface is read once.
    const surfaces = mocks.getLiveMlSections.mock.calls.map(
      ([surface]) => surface,
    );
    expect(surfaces).toEqual(
      expect.arrayContaining(['NEW_TAB_EN_US', 'NEW_TAB_FR_FR']),
    );
    expect(new Set(surfaces).size).toBe(surfaces.length);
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

    mocks.getLiveMlSections.mockResolvedValue(
      inSports(liveArticles(config.maxLiveArticlesPerTick + 10)),
    );

    expect(await enqueueLiveArticles()).toBe(config.maxLiveArticlesPerTick);
    expect(new Set(publishedUrls()).size).toBe(config.maxLiveArticlesPerTick);
  });

  it('publishes all articles when the limit is null', async () => {
    config.maxLiveArticlesPerTick = null;

    mocks.getLiveMlSections.mockResolvedValue(inSports(liveArticles(10)));

    expect(await enqueueLiveArticles()).toBe(10);
    expect(new Set(publishedUrls()).size).toBe(10);
  });

  it('reaches articles beyond the first few over successive runs', async () => {
    mocks.getLiveMlSections.mockResolvedValue(inSports(liveArticles(10)));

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
    expect(mocks.getLiveMlSections).not.toHaveBeenCalled();
    expect(mocks.publishMessage).not.toHaveBeenCalled();
  });

  it('publishes nothing for an empty result from the corpus', async () => {
    mocks.getLiveMlSections.mockResolvedValue([]);

    expect(await enqueueLiveArticles()).toBe(0);
    expect(mocks.publishMessage).not.toHaveBeenCalled();
  });

  it('refreshes the other surfaces when one fails, then reports it', async () => {
    mocks.getLiveMlSections
      .mockResolvedValue(inSports([LIVE_ARTICLE]))
      .mockRejectedValueOnce(new Error('Corpus API error: 503'));

    // The error reaches the caller so that Sentry records it; main.ts
    // logs it and waits for the next tick rather than exiting.
    await expect(enqueueLiveArticles()).rejects.toThrow(
      'Corpus API error: 503',
    );
    expect(publishedUrls()).toEqual([LIVE_ARTICLE.url]);
  });

  it('publishes an article once if any of its sections updates headlines', async () => {
    const shared = liveArticles(3);
    const sections: Record<string, LiveSection[]> = {
      NEW_TAB_EN_US: [
        { externalId: 'food', articles: [shared[0]] },
        { externalId: 'sports', articles: [shared[1]] },
      ],
      NEW_TAB_FR_FR: [
        {
          externalId: 'headlines__lFR_FR',
          articles: [shared[0], shared[1]],
        },
        {
          externalId: 'food__lFR_FR',
          articles: [shared[2]],
        },
      ],
    };
    mocks.getLiveMlSections.mockImplementation(
      async (surface) => sections[surface] ?? [],
    );
    config.maxLiveArticlesPerTick = null;

    expect(await enqueueLiveArticles()).toBe(2);
    expect(publishedUrls().sort()).toEqual([shared[0].url, shared[1].url]);
  });
});

describe('autoUpdatesHeadlines', () => {
  // Listed here rather than imported, so a typo in the source fails.
  const EN_US_ON = [
    'arts',
    'business',
    'education-science',
    'government',
    'headlines',
    'health',
    'mlb',
    'movies',
    'music',
    'nba',
    'nfl',
    'nhl',
    'soccer',
    'sports',
    'sports__exp5050',
    'tech',
    'tv',
  ];
  const EN_US_OFF = [
    'education',
    'finance',
    'food',
    'hobbies',
    'home',
    'society-parenting',
    'travel',
  ];
  const OTHER_SURFACE_ON = ['arts', 'government', 'headlines', 'sports'];
  const OTHER_SURFACE_OFF = [
    'business',
    'education',
    'education-science',
    'finance',
    'food',
  ];

  it.each([
    ...EN_US_ON.map((id) => ['NEW_TAB_EN_US', id, true] as const),
    ...EN_US_OFF.map((id) => ['NEW_TAB_EN_US', id, false] as const),
    ...OTHER_SURFACE_ON.map(
      (id) => ['NEW_TAB_FR_FR', `${id}__lFR_FR`, true] as const,
    ),
    ...OTHER_SURFACE_OFF.map(
      (id) => ['NEW_TAB_FR_FR', `${id}__lFR_FR`, false] as const,
    ),
    ['NEW_TAB_DE_DE', 'sports__exp5050__lDE_DE', true] as const,
  ])('on %s, section %s returns %s', (surface, externalId, expected) => {
    expect(autoUpdatesHeadlines(surface, externalId)).toBe(expected);
  });
});
