import { parseArgs } from 'node:util';
import {
  countBySource,
  countListings,
  deactivateMissing,
  getKnownPrices,
  refreshUnavailableFlags,
  touchListings,
  upsertListing,
} from '@rmb/db';
import { dedupe } from './dedupe.js';
import { shouldDeactivate } from './deactivation.js';
import { computePriceIndex } from './price-index.js';
import { computeRentalYield } from './rental-yield.js';
import { fetchHtml, setMinDelay } from './http.js';
import { assertCrawlable } from './robots.js';
import { bazosSource } from './sources/bazos.js';
import { nehnutelnostiSource } from './sources/nehnutelnosti.js';
import { realitySource } from './sources/reality.js';
import type { Coords, Source } from './sources/source.js';
import { toprealitySource } from './sources/topreality.js';
import { zoznamrealitSource } from './sources/zoznamrealit.js';

const SOURCES: Record<string, Source> = {
  nehnutelnosti: nehnutelnostiSource,
  reality: realitySource,
  topreality: toprealitySource,
  zoznamrealit: zoznamrealitSource,
  bazos: bazosSource,
};

/**
 * reality.sk odmieta klientov, ktorí sa nevydávajú za prehliadač — na náš
 * User-Agent vráti WAF stránku "Request Rejected". Ich robots.txt tie cesty
 * povoľuje, ale blokáciu berieme ako jasnejší signál a portál nesťahujeme.
 * Stratíme tým minimum: reality.sk zdieľa inzeráty aj ID s nehnutelnosti.sk,
 * takže by ich deduplikácia aj tak zlúčila. Dá sa spustiť cez `--source reality`.
 */
const BLOCKED_BY_DEFAULT = new Set(['reality']);

const DEFAULT_SOURCES = Object.keys(SOURCES).filter((name) => !BLOCKED_BY_DEFAULT.has(name));

/**
 * Časový rozpočet celého zberu (`SCRAPE_DEADLINE_MIN`, v minútach od štartu).
 * Na Actions má job tvrdý strop; keď ho zber prekročí, GitHub ho zabije a
 * mapa sa v ten deň nenasadí vôbec. Radšej skončíme skôr, uložíme, čo máme,
 * a zvyšok dotiahne ďalší beh — nezmenené inzeráty sa aj tak preskakujú.
 */
const DEADLINE_MIN = Number(process.env.SCRAPE_DEADLINE_MIN ?? 0);
const deadlineAt = DEADLINE_MIN > 0 ? Date.now() + DEADLINE_MIN * 60_000 : Infinity;

function pastDeadline(): boolean {
  return Date.now() >= deadlineAt;
}

interface RunStats {
  saved: number;
  skipped: number;
  failed: number;
  /** Nezmenené inzeráty, ktorým sme detail vôbec nesťahovali. */
  unchanged: number;
  /** Zber sa zastavil na časovom limite skôr, než prešiel všetko. */
  cutShort?: boolean;
}

interface Collected {
  urls: string[];
  /** Ceny zo zoznamov, ak ich zdroj vie dať. */
  prices: Map<string, number | null>;
}

async function collectDetailUrls(
  source: Source,
  limit: number,
  maxPages: number,
): Promise<Collected> {
  const seen = new Set<string>();
  const urls: string[] = [];
  const prices = new Map<string, number | null>();

  for (const [categoryIndex, category] of source.categories.entries()) {
    console.log(`\n  kategória "${category}"`);

    let consecutiveErrors = 0;

    for (let page = 1; page <= maxPages && urls.length < limit; page++) {
      const listUrl = source.listUrl(categoryIndex, page);
      process.stdout.write(`    strana ${page}: `);

      let result;
      try {
        result = source.parseListPage(await fetchHtml(listUrl), listUrl);
        consecutiveErrors = 0;
      } catch (err) {
        console.log(`chyba (${(err as Error).message})`);
        // portály zastropujú hĺbku stránkovania a ďalej vracajú 404;
        // nemá zmysel búchať na zavreté dvere ďalších tristo strán
        if (++consecutiveErrors >= 3) {
          console.log('    tri chyby po sebe — kategóriu končím');
          break;
        }
        continue;
      }

      for (const [url, price] of result.prices ?? []) prices.set(url, price);

      const fresh = result.detailUrls.filter((u) => !seen.has(u));
      for (const u of fresh) {
        seen.add(u);
        urls.push(u);
      }

      console.log(
        `${fresh.length} nových` +
          (result.totalCount ? ` (portál hlási ${result.totalCount} spolu)` : ''),
      );

      // Prázdna strana znamená koniec kategórie, nie koniec celého zdroja.
      // Pri zdrojoch, ktoré filtrujú lokalitu až z textu, ale nula zhôd
      // neznamená nula inzerátov — tam sa pýtame na `itemsOnPage`.
      const pageWasEmpty = result.itemsOnPage != null ? result.itemsOnPage === 0 : fresh.length === 0;
      if (pageWasEmpty) break;
    }

    if (urls.length >= limit) break;
  }

  return { urls: urls.slice(0, limit), prices };
}

async function scrapeSource(source: Source, limit: number, maxPages: number): Promise<RunStats> {
  console.log(`\n${'='.repeat(60)}\nZdroj: ${source.name} (limit ${limit})`);
  const startedAt = new Date().toISOString();

  setMinDelay(source.minDelayMs ?? 0);

  const { crawlDelayMs } = await assertCrawlable([source.listUrl(0, 1)]);
  if (crawlDelayMs != null) {
    console.log(`  robots.txt žiada pauzu ${crawlDelayMs} ms — rešpektujem ju`);
    setMinDelay(Math.max(source.minDelayMs ?? 0, crawlDelayMs));
  }

  const { urls: detailUrls, prices } = await collectDetailUrls(source, limit, maxPages);

  // Detail sťahujeme len tomu, čo je nové alebo čomu sa zmenila cena.
  // Zvyšku stačí posunúť `scraped_at`, aby ho záver behu nezhasol ako zmiznutý.
  const known = getKnownPrices(source.name);
  const startedAtIso = startedAt;
  const unchanged = detailUrls.filter((url) => {
    if (!known.has(url)) return false;
    const listed = prices.get(url);
    // cenu dohodou nevieme porovnať, tak radšej stiahneme detail
    return listed != null && listed === known.get(url);
  });
  const toFetch = detailUrls.filter((url) => !unchanged.includes(url));

  touchListings(unchanged, startedAtIso);

  console.log(
    `\n  sťahujem ${toFetch.length} detailov` +
      (unchanged.length > 0 ? ` (${unchanged.length} nezmenených preskakujem)` : ''),
  );

  const stats: RunStats = { saved: 0, skipped: 0, failed: 0, unchanged: unchanged.length };

  for (const [index, url] of toFetch.entries()) {
    if (pastDeadline()) {
      stats.cutShort = true;
      console.log(
        `  ⏱ časový limit ${DEADLINE_MIN} min — končím po ${index}/${toFetch.length} detailoch, ` +
          'zvyšok dotiahne ďalší beh',
      );
      break;
    }
    const progress = `  [${index + 1}/${toFetch.length}]`;
    try {
      const html = await fetchHtml(url);

      // niektoré portály držia polohu mimo detailu — dotiahneme ju zvlášť
      let coords: Coords | null = null;
      if (source.coordsUrl && source.parseCoords) {
        const mapUrl = source.coordsUrl(html, url);
        if (mapUrl) coords = source.parseCoords(await fetchHtml(mapUrl));
      }

      const listing = source.parseDetail(html, url, coords);
      if (!listing) {
        stats.skipped++;
        continue;
      }

      upsertListing(listing);
      stats.saved++;

      if (stats.saved % 25 === 0 || detailUrls.length < 30) {
        console.log(
          `${progress} ${listing.price?.toLocaleString('sk-SK') ?? '—'} € · ` +
            `${listing.areaM2 ?? '—'} m² · ${listing.address ?? '—'}`,
        );
      }
    } catch (err) {
      stats.failed++;
      console.log(`${progress} CHYBA ${url}: ${(err as Error).message}`);
    }
  }

  console.log(
    `\n  ${source.name}: uložených ${stats.saved}, nezmenených ${stats.unchanged}, ` +
      `preskočených ${stats.skipped}, chýb ${stats.failed}`,
  );

  // Nestiahnuté inzeráty nemajú posunutý `scraped_at` — zhasnúť ich by
  // znamenalo vyhodiť z mapy tisícky živých bytov len preto, že nebol čas.
  if (stats.cutShort) {
    console.log('  zmiznuté inzeráty nezhasínam: zber nedobehol pre časový limit');
    return stats;
  }

  const inDb = countBySource().find((row) => row.source === source.name)?.total ?? 0;
  const verdict = shouldDeactivate({
    collected: detailUrls.length,
    limit,
    fetched: toFetch.length,
    failed: stats.failed,
    inDb,
  });

  if (verdict.deactivate) {
    const gone = deactivateMissing(source.name, startedAt);
    if (gone > 0) console.log(`  ${gone} inzerátov už na portáli nie je — označené za neaktívne`);
  } else {
    console.log(`  zmiznuté inzeráty nezhasínam: ${verdict.reason}`);
  }

  return stats;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      source: { type: 'string', default: 'all' },
      limit: { type: 'string', default: '100' },
      'max-pages': { type: 'string', default: '50' },
      'skip-dedupe': { type: 'boolean', default: false },
    },
  });

  const names =
    values.source === 'all' ? DEFAULT_SOURCES : values.source!.split(',').map((s) => s.trim());

  if (values.source === 'all') {
    console.log(`Preskakujem: ${[...BLOCKED_BY_DEFAULT].join(', ')} (portál blokuje neprehliadačových klientov)`);
  }

  const limit = Number(values.limit);
  const maxPages = Number(values['max-pages']);
  const total: RunStats = { saved: 0, skipped: 0, failed: 0, unchanged: 0 };

  for (const name of names) {
    const source = SOURCES[name];
    if (!source) {
      throw new Error(`Neznámy zdroj "${name}". Dostupné: ${Object.keys(SOURCES).join(', ')}`);
    }

    if (pastDeadline()) {
      console.log(`\nZdroj ${name} preskakujem — vypršal časový limit ${DEADLINE_MIN} min`);
      continue;
    }

    const stats = await scrapeSource(source, limit, maxPages);
    total.saved += stats.saved;
    total.skipped += stats.skipped;
    total.failed += stats.failed;
    total.unchanged += stats.unchanged;
  }

  console.log(
    `\n${'='.repeat(60)}\nSpolu: uložených ${total.saved}, nezmenených ${total.unchanged}, ` +
      `preskočených ${total.skipped}, chýb ${total.failed}`,
  );

  // Pred deduplikáciou aj indexom: rezervované byty a dopyty nemajú čo
  // ovplyvňovať medián okolia ani sa párovať ako duplicity.
  const reflagged = refreshUnavailableFlags();
  if (reflagged > 0) {
    console.log(`Príznak dostupnosti prepočítaný: ${reflagged} inzerátov zmenilo stav`);
  }

  if (!values['skip-dedupe']) {
    const result = dedupe();
    console.log(
      `Deduplikácia: ${result.marked} duplicít (${result.byId} podľa zhodného ID, ` +
        `${result.byMatch} podľa polohy a parametrov)`,
    );
  }

  // až po deduplikácii — index sa počíta z toho, čo je naozaj na mape
  const index = computePriceIndex();
  console.log(
    `Index cien: dopočítaný pre ${index.computed} bytov, ${index.skipped} bez dostatku susedov`,
  );

  // až po indexe cien — obe stoja na tom istom očistenom stave
  const yields = computeRentalYield();
  console.log(
    `Výnos: dopočítaný pre ${yields.computed} bytov, ${yields.skipped} bez prenájmov v okolí`,
  );

  const counts = countListings();
  console.log(`V databáze: ${counts.total} inzerátov, ${counts.unique} unikátnych na mape.`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
