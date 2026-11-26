import { randomUUID } from 'node:crypto';
import {
  crawlConfig,
  getLiveMlSections,
  type CrawlArticleMessage,
  type LiveArticle,
} from 'crawl-common';
import { publishMessage } from 'pubsub';
import config from './config.js';
import { pages } from './pages.js';
import { randomBatch } from './random-batch.js';

// A market launches with its publisher pages, so the surfaces we crawl
// pages for are the ones with live articles to refresh.
const SURFACES = [
  ...new Set(pages.flatMap((page) => page.contexts.map((c) => c.surface_id))),
];

// ML feeds whose live articles take the publisher's revised headline and
// excerpt: one list editorial chose for en-US, and one for every other
// surface. Editorial finds publisher revisions worse in the other feeds,
// and in custom sections, so those keep the curated text.
const EN_US_FEEDS = new Set([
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
  'tech',
  'tv',
]);
const OTHER_SURFACE_FEEDS = new Set([
  'arts',
  'government',
  'headlines',
  'sports',
]);

/**
 * Return whether an ML section auto-updates the headline, and with it
 * the excerpt, of its live articles. A section id is its feed id plus
 * suffixes for the locale and experiment arm, such as
 * 'sports__exp5050__lDE_DE', so the feed id is the part before '__'.
 */
export function autoUpdatesHeadlines(
  surface: string,
  sectionId: string,
): boolean {
  const feeds = surface === 'NEW_TAB_EN_US' ? EN_US_FEEDS : OTHER_SURFACE_FEEDS;
  return feeds.has(sectionId.split('__')[0]);
}

/**
 * Enqueue a batch of the live articles whose headlines auto-update for
 * re-extraction, and return how many jobs went out.
 */
export async function enqueueLiveArticles(): Promise<number> {
  // if the config value is 0, return early.
  if (config.maxLiveArticlesPerTick === 0) {
    return 0;
  }

  const results = await Promise.allSettled(
    SURFACES.map(async (surface) =>
      (await getLiveMlSections(surface))
        .filter((section) => autoUpdatesHeadlines(surface, section.externalId))
        .flatMap((section) => section.articles),
    ),
  );

  // A corpus item is shared by every section and surface it is scheduled
  // on, so one job covers it.
  const fetched = results.flatMap((r) =>
    r.status === 'fulfilled' ? r.value : [],
  );
  const liveArticles = [...new Map(fetched.map((a) => [a.url, a])).values()];

  // if there is a limit set on live articles to process per tick, honor it.
  // a null value means no limit - process all of them.
  const batch: LiveArticle[] =
    config.maxLiveArticlesPerTick !== null
      ? randomBatch(liveArticles, config.maxLiveArticlesPerTick)
      : liveArticles;

  await Promise.all(batch.map(publishCrawlJob));

  // Throw only after publishing, so one failing surface does not stop the
  // refresh on the others, and Sentry still records the failure.
  const failure = results.find((r) => r.status === 'rejected');
  if (failure) {
    throw failure.reason;
  }

  return batch.length;
}

/**
 * Publish one crawl-article job for a live article. `source_url` is the
 * article itself because no publisher page led the crawler here, and
 * `corpus_item` rides along so the worker can correct a curated
 * headline or excerpt that the publisher has since revised.
 */
async function publishCrawlJob(article: LiveArticle): Promise<void> {
  const message: CrawlArticleMessage = {
    url: article.url,
    source_url: article.url,
    crawl_id: randomUUID(),
    enqueued_at: new Date().toISOString(),
    article_refresh_minutes: config.liveArticleRefreshMinutes,
    corpus_item: article.corpus_item,
  };

  await publishMessage(crawlConfig.crawlArticlePubSub.topic, message);
}
