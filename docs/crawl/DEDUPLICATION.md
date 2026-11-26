# Deduplication

This document explains how the crawl workers avoid redundant work and stay safe
under duplicate delivery. For the components and data flow, see
[ARCHITECTURE.md](ARCHITECTURE.md). The design philosophy is to balance
simplicity, cost-efficiency, and resilience to failures.

## The problem this solves

The same URL can reach the crawler many times. Most often it is because a page
still lists an article we already extracted, or because several pages carry it.
We do not want to pay Zyte to re-extract articles needlessly, yet in other
scenarios we _do_ want to extract the same URL again. The most common scenarios
are listed below.

| Why the same article URL comes back | Fetch it again? |
|---|---|
| A page is crawled again and still links the article | ❌ No, we extracted it recently |
| Several publisher pages link the same article | ❌ No, one extraction serves them all |
| The article returns a 404 or other non-recoverable error | ❌ No, there is nothing left to fetch |
| At-least-once delivery duplicates a job | ❌ No, another worker has it or already did it |
| An article is live on New Tab in a feed that auto-updates headlines | ✅ Yes, every 15 minutes so headlines remain accurate |
| Extraction fails with a [520](https://docs.zyte.com/zyte-api/usage/errors.html#ban-responses) or other recoverable error | ✅ Yes, Zyte recommends retrying, and doesn't charge for them |
| Zyte experiences an outage | ✅ Yes, because the crawler should recover on its own |
| Our record of the extraction expired | ✅ Yes, we balance the cost of re-extracting old featured articles against the cost of storing more records in Redis |

## Guarding an article extraction

```mermaid
%%{init: {'flowchart': {'rankSpacing': 16, 'nodeSpacing': 40, 'wrappingWidth': 300}}}%%
flowchart TD
    START([crawl-article job delivered]):::worker --> FRESH{"Extracted<br/>recently?"}:::worker
    FRESH -- Yes --> DONE
    FRESH -- No --> LOCK["Acquire <code>article:lock</code>"]:::redis
    LOCK --> HELD{"Already<br/>locked?"}:::worker
    HELD -- Yes --> DONE
    HELD -- No --> CLAIM["Claim <code>article:extracted</code><br/>for an hour"]:::redis
    CLAIM --> ZYTE[Extract the article via Zyte API]:::zyte
    ZYTE -- "recoverable failure" --> RETRY([Retried once the claim expires]):::done
    ZYTE -- "permanent failure" --> MARK["Confirm <code>article:extracted</code><br/>for the refresh window"]:::redis
    ZYTE -- content --> HASH["Compare with <code>article:content</code>"]:::redis
    HASH --> CHANGED{"Content<br/>changed?"}:::worker
    CHANGED -- Yes --> PUB[Publish event to articles topic]:::pub
    PUB --> STORE["Store <code>article:content</code>"]:::redis
    CHANGED -- No --> STORE
    STORE --> MARK
    MARK --> DONE([Done]):::done

    classDef worker fill:#2c3e50,stroke:#1a252f,color:#ecf0f1;
    classDef redis fill:#0e6655,stroke:#073b31,color:#e8f8f5;
    classDef zyte fill:#616a6b,stroke:#2c3232,color:#f2f4f4;
    classDef pub fill:#7d3c98,stroke:#4a235a,color:#f4ecf7;
    classDef done fill:#eaeded,stroke:#95a5a6,color:#2c3e50;
```

Three mechanisms make the workers idempotent, so handling the same job twice
costs no more than handling it once:

1. The **freshness check** skips any URL extracted within its refresh window,
   so the crawler does not re-fetch the same content on every delivery.
2. The **lock** serializes concurrent workers on the same URL, so only one calls
   Zyte and the rest skip.
3. The **content hash**, taken over every content column of `crawl.articles`,
   limits publishing to changed content, so unchanged articles do not fill
   BigQuery with duplicates.

The `article:extracted` marker is written twice. The worker claims the URL for
an hour before the Zyte call, then rewrites it for the full refresh window once
the work is done, meaning a successful extraction or a permanent failure. The
claim stops one failure from multiplying: Pub/Sub would otherwise redeliver the
message up to five times, and the same URL is often linked from several pages. A
recoverable failure leaves only the claim, so the URL is tried again on the
first page crawl after the hour is up.

## Refresh windows

| Variable | What it sets | Default | Shorter | Longer |
|---|---|---|---|---|
| `pageRefreshMinutes` | How often the scheduler enqueues a page | 20 min | Faster discovery | Main lever to lower Zyte cost |
| `minPageRefreshFraction` | Skips a page crawled within this fraction of `pageRefreshMinutes` | 0.5 (10 min) | Duplicate deliveries more likely to be crawled again | Scheduled crawls skipped when the queue lags |
| `discoveredArticleRefreshDays` | How long an extracted article is left alone | 30 days | Less Redis memory usage | Slightly fewer Zyte calls |
| `liveArticleRefreshMinutes` | How often a curated article is re-extracted | 15 min | Fresher headlines | Fewer Zyte calls |
| `articleAttemptTtlMinutes` | How long a failed attempt blocks the next one | 60 min | Faster recovery from a block | Fewer requests on URLs that keep failing |

Every crawl-article job carries its own window in `article_refresh_minutes`, so
the cadence is set where the job is enqueued rather than in worker config, and
the worker needs no notion of which kind of article it holds. The scheduler
sets `liveArticleRefreshMinutes` on a live article, so the freshness check
measures against the scheduler's cadence; a discovered article carries no
window, so the check falls back to `discoveredArticleRefreshDays`.

## The scheduler and the discovery worker

The scheduler keeps no state for pages. Each page is crawled every
`pageRefreshMinutes` at an offset derived from a hash of its URL, and every
minute the scheduler enqueues the pages whose offset matches. A restart keeps
every page at the same offset. A new scheduler starts at the next minute, so a
deploy that takes longer than that delays the pages it skipped by one interval.

The discovery worker guards its page crawls with a freshness check and a lock of
its own, and checks each discovered article against `article:extracted` so it
does not queue a URL that was extracted recently.

## Redis state

| Key | Written by | Purpose |
|---|---|---|
| `page:fetch` | Discovery Worker | Last time a page crawl started |
| `page:lock` | Discovery Worker | Guard against concurrent page crawls |
| `article:extracted` | Article Worker | Last time an article extraction finished |
| `article:lock` | Article Worker | Guard against concurrent extractions |
| `article:content` | Article Worker | Content hash for change detection |

Markers and content hashes are retained for the longest refresh window, 30 days,
so the key space stays bounded by how many distinct URLs the crawler has seen
recently rather than growing forever. Lengthening a window means lengthening
retention with it.

## Duplicates that still reach BigQuery

Both tables hold more than one row per URL by design. `article_discoveries`
gets a row each time a crawl finds the article, and `articles` gets one each
time the extracted content changes. Those rows are history, not duplicates: the
`crawled_at` and `extracted_at` timestamps distinguish them.

Pub/Sub loads BigQuery with at-least-once delivery, so real duplicates arrive
too: the same event written more than once. The worker sets `extracted_at` and
`crawled_at` into the payload before publishing, so the copies are identical.
Downstream queries in Metaflow drop them with a
[QUALIFY](https://docs.cloud.google.com/bigquery/docs/reference/standard-sql/query-syntax#qualify_clause)
clause over the columns that identify one event: `url` and `extracted_at` for
`articles`, and `url`, `source_url`, `crawled_at`, `surface_id` and `topic` for
`article_discoveries`, which holds one row per context per crawl. As a future
improvement we could move deduplication to an ETL job to simplify downstream
consumers.
