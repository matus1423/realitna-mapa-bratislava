import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const yml = readFileSync(new URL('../../../.github/workflows/crawl.yml', import.meta.url), 'utf8');

/** Bez komentárov — inak by kontrolu spustilo aj to, čo je len opísané v poznámke. */
const kod = yml
  .split('\n')
  .filter((line) => !/^\s*#/.test(line))
  .join('\n');

const start = readFileSync(
  new URL('../../../.github/workflows/start-crawl.yml', import.meta.url),
  'utf8',
);

/**
 * Štartér hľadá dnešné behy podľa názvu. Keď sa `run-name` v crawl.yml
 * a mená, ktoré štartér hľadá, rozídu, spúšťal by zber každú hodinu dookola
 * — alebo by topreality nespustil nikdy. Bez chyby, len zlé dáta.
 */
test('štartér hľadá presne tie názvy behov, ktoré zber dostáva', () => {
  assert.ok(
    kod.includes("run-name: Zber ${{ inputs.sources || 'denný' }}"),
    'zmenil sa run-name zberu — uprav aj start-crawl.yml',
  );
  assert.ok(start.includes("grep -qx 'Zber denný'"), 'štartér nehľadá denný zber');
  assert.ok(
    start.includes("grep -qx 'Zber topreality'") &&
      start.includes('gh workflow run crawl.yml -f sources=topreality'),
    'štartér nespúšťa týždenné topreality',
  );
});

/**
 * Plánované behy GitHub odkladal o 5–10 h, mapa bola hotová až poobede.
 * Zber sa preto spúšťa cez workflow_dispatch zo štartéra, nie vlastným cronom.
 */
test('zber nemá vlastný cron a dva behy naraz nebežia', () => {
  assert.ok(!/- cron:/.test(kod), 'zber nesmie mať vlastný (oneskorený) cron');
  assert.ok(/workflow_dispatch:/.test(kod), 'zber sa musí dať spustiť zo štartéra');
  assert.ok(/cancel-in-progress: false/.test(kod), 'behy si musia počkať, nie prepisovať databázu');
});

/**
 * Kroky, ktoré stavajú a nasadzujú mapu, mali podmienku na prítomnosť tokenu.
 * Znamenalo to, že bez tokenu sa ticho preskočia a beh sa nahlási ako úspešný
 * — mapa by zamrzla a nikto by sa to nedozvedel.
 */
test('chýbajúci token na Vercel musí beh zhodiť, nie ticho preskočiť', () => {
  assert.ok(
    !/if: env\.VERCEL_TOKEN/.test(kod),
    'podmienka na token tlmí poplach — nasadenie sa nesmie ticho preskakovať',
  );
  assert.ok(
    /if \[ -z "\$VERCEL_TOKEN" \]; then[\s\S]*?exit 1/.test(kod),
    'chýba kontrola, ktorá pri prázdnom tokene beh zhodí',
  );
});

/**
 * Repo je verejné kvôli minútam na Actions. Keby sa publikovanie vetvy `data`
 * vrátilo, bol by z nej verejne stiahnuteľný celý dataset — presne to, čomu
 * sme sa chceli vyhnúť. Beh preto nemá do repa čo zapisovať.
 */
test('dataset sa nesmie publikovať do repa', () => {
  assert.ok(!/checkout -q -b data/.test(kod), 'vetva `data` sa nesmie publikovať');
  assert.ok(!/contents: write/.test(kod), 'beh nemá dôvod zapisovať do verejného repa');
});

/**
 * Verejné repo bez commitu 60 dní → GitHub plánované behy potichu vypne.
 * 17.–23. 11. sa mapa preto vôbec neaktualizovala. Každý beh ich preto
 * znova zapína, čím sa odpočet vynuluje.
 */
test('štartér aj zber si musia sami udržiavať plán zapnutý', () => {
  for (const [nazov, yaml] of [['crawl.yml', kod], ['start-crawl.yml', start]] as const) {
    assert.ok(/actions: write/.test(yaml), `${nazov}: bez \`actions: write\` sa plán nedá zapnúť`);
    assert.ok(
      /if: always\(\)[\s\S]{0,300}for wf in [^\n]*start-crawl\.yml/.test(yaml) &&
        /actions\/workflows\/\$wf\/enable/.test(yaml),
      `${nazov}: chýba krok, ktorý po každom behu plán znova zapne`,
    );
  }
});

/**
 * Keď zber prekročí timeout jobu, GitHub ho zabije a mapa sa v ten deň
 * nenasadí. Vlastný limit zberu musí nechať rezervu na export a nasadenie.
 */
test('limit zberu musí byť s rezervou pod timeoutom jobu', () => {
  const timeout = Number(/timeout-minutes: (\d+)/.exec(kod)?.[1]);
  const deadline = Number(/deadline=(\d+)/.exec(kod)?.[1]);
  assert.ok(/SCRAPE_DEADLINE_MIN: \$\{\{ steps\.pick\.outputs\.deadline \}\}/.test(kod));
  assert.ok(/date -d 'today 09:30'/.test(kod), 'denný zber musí skončiť do 09:30');

  assert.ok(timeout > 0 && timeout <= 360, 'GitHub job dlhší ako 6 h nepustí');
  assert.ok(deadline > 0, 'zber nemá časový limit');
  assert.ok(timeout - deadline >= 30, `rezerva ${timeout - deadline} min je primalá`);
});

test('zlyhaný zber sa raz automaticky zopakuje', () => {
  const retry = readFileSync(new URL('../../../.github/workflows/retry-crawl.yml', import.meta.url), 'utf8');
  assert.ok(retry.includes("workflows: ['Zber inzerátov']"), 'opakovanie nesleduje správny workflow');
  assert.ok(/run_attempt == 1/.test(retry), 'opakovanie sa musí obmedziť na jeden pokus');
});
