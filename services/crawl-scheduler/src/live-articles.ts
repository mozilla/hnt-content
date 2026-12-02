import { randomUUID } from 'node:crypto';
import {
  crawlConfig,
  getScheduledSectionItems,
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

/**
 * Enqueue a batch of the live articles in sections set to auto-update
 * for re-extraction, and return how many jobs went out.
 */
export async function enqueueLiveArticles(): Promise<number> {
  // if the config value is 0, return early.
  if (config.maxLiveArticlesPerTick === 0) {
    return 0;
  }

  // A result is {status: 'fulfilled', value} or {status: 'rejected', reason}.
  const results = await Promise.allSettled(
    SURFACES.map((surface) => getScheduledSectionItems(surface)),
  );

  // A corpus item is shared by every surface it is scheduled on, so one
  // job covers it.
  const seen = new Set<string>();
  const liveArticles = results
    .flatMap((r) => (r.status === 'fulfilled' ? r.value : []))
    .filter((article) => {
      if (seen.has(article.url)) {
        return false;
      }
      seen.add(article.url);
      return true;
    });

  // if there is a limit set on live articles to process per tick, honor it.
  // a null value means no limit - process all of them.
  const batch: LiveArticle[] =
    config.maxLiveArticlesPerTick !== null
      ? randomBatch(liveArticles, config.maxLiveArticlesPerTick)
      : liveArticles;

  await Promise.all(batch.map(publishCrawlJob));

  // Throw only after publishing, so one failing surface does not stop the
  // refresh on the others, and Sentry still records every failure.
  const failures = results.flatMap((r) =>
    r.status === 'rejected' ? [r.reason] : [],
  );
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, 'Corpus API requests failed');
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
