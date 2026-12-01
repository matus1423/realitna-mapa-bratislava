function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const REQUEST_TIMEOUT_MS = 30_000;
const RETRY_WAITS_MS = [5_000, 20_000, 60_000];

/** Odpoveď, pri ktorej má zmysel to skúsiť znova — portál je preťažený, nie zavretý. */
function isTransientStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * `fetch` s časovým limitom a opakovaním pri výpadku siete alebo 5xx/429.
 * Jeden neodpovedajúci request na topreality.sk zhodil celý nedeľný beh
 * (15. 11.) — chyba spojenia pritom zvyčajne o pár sekúnd zmizne.
 * 404 a podobné vracia hneď, tie sa opakovaním nezmenia.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  waitsMs: readonly number[] = RETRY_WAITS_MS,
): Promise<Response> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= waitsMs.length; attempt++) {
    if (attempt > 0) {
      const wait = waitsMs[attempt - 1]!;
      console.log(`    opakujem o ${wait / 1000} s (${(lastError as Error).message}) — ${url}`);
      await sleep(wait);
    }

    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!isTransientStatus(res.status) || attempt === waitsMs.length) return res;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError;
}

