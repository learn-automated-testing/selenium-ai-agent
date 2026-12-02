/**
 * Locked locators and the spec lock.
 *
 * Locked locators (profile setting locatorSource: "locked", on in strict): a test may only use locators a person
 * has seen: the ones in locators.json, the "Elements" of the approved plan it implements, and selectors taught
 * with teach_selector. A locator the model came up with on its own is refused, so a test never passes on a guess.
 *
 * Spec lock: generator_write_test stores a hash of the approved plan with the test. When the plan changes later,
 * the test no longer implements what was approved: reported in guided, blocked in strict.
 */

import { createHash } from 'crypto';
import path from 'path';
import { getOutputDir } from '../utils/paths.js';

export const LOCATORS_FILENAME = 'locators.json';

export interface FoundLocator {
  strategy: string;
  value: string;
  line: number;
}

const Q = String.raw`(?<q>['"\x60])((?:\\.|(?!\k<q>).)*)\k<q>`;

const EXTRACTORS: Array<{ re: RegExp; strategy: (m: RegExpExecArray) => string; value: (m: RegExpExecArray) => string }> = [
  // Python: By.ID, "x"   By.CSS_SELECTOR, 'x'
  { re: new RegExp(String.raw`By\.([A-Z_]+)\s*,\s*` + Q, 'g'), strategy: m => m[1].toLowerCase(), value: m => m[3] },
  // Java / C# / JS: By.id("x")  By.CssSelector("x")  By.css('x')
  { re: new RegExp(String.raw`By\.(\w+)\(\s*` + Q + String.raw`\s*\)`, 'g'), strategy: m => m[1].toLowerCase(), value: m => m[3] },
  // WebdriverIO / Playwright / DOM
  { re: new RegExp(String.raw`\$\$?\(\s*` + Q + String.raw`\s*\)`, 'g'), strategy: () => 'css', value: m => m[2] },
  { re: new RegExp(String.raw`\.locator\(\s*` + Q, 'g'), strategy: () => 'css', value: m => m[2] },
  { re: new RegExp(String.raw`querySelector(?:All)?\(\s*` + Q, 'g'), strategy: () => 'css', value: m => m[2] },
  { re: new RegExp(String.raw`getByTestId\(\s*` + Q, 'g'), strategy: () => 'testid', value: m => m[2] },
  // Robot Framework: id=x  css:x  xpath=//x
  { re: /(?:^|\s)(id|css|xpath|name|class|link|data-testid)[:=](\S+(?: \S+)*?)(?=\s{2,}|\t|$)/gm, strategy: m => m[1].toLowerCase(), value: m => m[2] },
];

/** The locators a test uses, with their strategy (id, css_selector, xpath, ...). */
export function extractLocators(code: string): FoundLocator[] {
  const out: FoundLocator[] = [];
  const seen = new Set<string>();
  const lineOf = (index: number) => code.slice(0, index).split('\n').length;
  for (const { re, strategy, value } of EXTRACTORS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(code)) !== null) {
      const v = value(m);
      const s = strategy(m);
      if (!v || seen.has(`${s}\u0000${v}`)) continue;
      seen.add(`${s}\u0000${v}`);
      out.push({ strategy: s, value: v, line: lineOf(m.index) });
    }
  }
  return out.sort((a, b) => a.line - b.line);
}

/** Quotes inside selectors written either way: [data-testid='x'] = [data-testid="x"]. */
function normQuotes(s: string): string {
  return s.trim().replace(/'/g, '"');
}

/** Every spelling an allowed locator matches: "#q" also allows By.ID "q"; 'css=#q' allows "#q". */
function spellings(locator: string): string[] {
  let l = locator.trim().replace(/^`|`$/g, '');
  const prefixed = /^(css|id|xpath|name|data-testid)[:=](.+)$/i.exec(l);
  const out = new Set<string>();
  if (prefixed) {
    const [, kind, rest] = prefixed;
    l = rest;
    if (kind.toLowerCase() === 'id') out.add(`#${rest}`);
    if (kind.toLowerCase() === 'data-testid') out.add(`[data-testid="${rest}"]`);
  }
  out.add(l);
  const id = /^#([A-Za-z][\w-]*)$/.exec(l);
  if (id) out.add(id[1]);
  const testId = /^\[data-test(?:id|-id)?=["']?([^"'\]]+)["']?\]$/.exec(l);
  if (testId) out.add(testId[1]);
  return [...out].map(normQuotes);
}

export interface AllowedLocators {
  values: Set<string>;
  /** Locators with a placeholder, such as [data-testid="add-to-cart-<id>"]: one per product, row or item. */
  patterns?: RegExp[];
  sources: string[];
}

/** A locator with a <placeholder> as a pattern: [data-testid="add-to-cart-<id>"] allows add-to-cart-2, add-to-cart-10. */
function placeholderPattern(locator: string): RegExp | null {
  if (!/<[\w -]+>/.test(locator)) return null;
  const parts = locator.split(/<[\w -]+>/).map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts.join('[\\w-]+')}$`);
}

/**
 * One cell of the Elements table can hold several locators: "`#a` / `#b`", "`[data-testid="x"] / [data-testid="y"]`",
 * a range "`[data-testid="first"] … [data-testid="last"]`" (both ends) or a short form "`[data-testid="pay-card"] / pay-ideal`"
 * (the same attribute with another value).
 */
function cellLocators(cell: string): string[] {
  const spans = [...cell.matchAll(/`([^`]+)`/g)].map(m => m[1]);
  const out: string[] = [];
  for (const span of spans.length ? spans : [cell]) {
    let attr: string | null = null;
    for (const raw of span.split(/\s+(?:\/|…|\.\.\.)\s+/)) {
      const part = raw.trim();
      if (!part) continue;
      const bare = /^[A-Za-z0-9][\w-]*$/.test(part);
      if (bare && attr) {
        out.push(`[${attr}="${part}"]`);
        continue;
      }
      const a = /^\[([\w-]+)=["']?[^"'\]]*["']?\]$/.exec(part);
      attr = a ? a[1] : null;
      out.push(part);
    }
  }
  return out;
}

/** The "Elements" table of a plan rendered by planner_save_plan: | Element | `locator` |. */
export function planElementLocators(plan: string): string[] {
  const start = plan.search(/^##\s+Elements\s*$/m);
  if (start < 0) return [];
  const rest = plan.slice(start).split('\n').slice(1);
  const out: string[] = [];
  for (const line of rest) {
    if (/^##\s/.test(line)) break;
    const m = /^\|.*?\|\s*(`.+`)\s*\|\s*$/.exec(line.replace(/\\\|/g, '\u0001'));
    if (m) out.push(...cellLocators(m[1].replace(/\u0001/g, '|')));
  }
  return out;
}

/** The locked locator set: locators.json, the plan's elements and the taught selectors. */
export async function loadAllowedLocators(opts: { plan?: string; dir?: string } = {}): Promise<AllowedLocators> {
  const fs = await import('fs/promises');
  const dir = opts.dir ?? getOutputDir();
  const values = new Set<string>();
  const sources: string[] = [];
  const add = (l: string) => spellings(l).forEach(s => values.add(s));

  try {
    const raw = JSON.parse(await fs.readFile(path.join(dir, LOCATORS_FILENAME), 'utf-8')) as unknown;
    const list = Array.isArray(raw) ? raw : (raw as { locators?: unknown[] }).locators ?? [];
    let n = 0;
    for (const e of list) {
      const loc = typeof e === 'string' ? e : (e as { locator?: string }).locator;
      if (typeof loc === 'string' && loc.trim()) { add(loc); n++; }
    }
    sources.push(`${LOCATORS_FILENAME} (${n})`);
  } catch { /* no file */ }

  if (opts.plan) {
    const fromPlan = planElementLocators(opts.plan);
    fromPlan.forEach(add);
    if (fromPlan.length) sources.push(`the plan's Elements (${fromPlan.length})`);
  }

  try {
    const hints = JSON.parse(await fs.readFile(path.join(dir, 'selector-hints.json'), 'utf-8')) as Record<string, Record<string, Array<{ css: string }>>>;
    let n = 0;
    for (const scopes of Object.values(hints)) for (const list of Object.values(scopes)) for (const h of list) { if (h.css) { add(h.css); n++; } }
    if (n) sources.push(`taught selectors (${n})`);
  } catch { /* none taught */ }

  const patterns = [...values].map(placeholderPattern).filter((p): p is RegExp => p !== null);
  return { values, patterns, sources };
}

/** The locators in the code that are not in the locked set. */
export function unlockedLocators(code: string, allowed: AllowedLocators): FoundLocator[] {
  return extractLocators(code).filter(l => {
    const v = normQuotes(l.value);
    return !allowed.values.has(v) && !(allowed.patterns ?? []).some(p => p.test(v));
  });
}

export function lockedLocatorsMessage(missing: FoundLocator[], allowed: AllowedLocators, what: 'Test' | 'Fix'): string {
  const list = missing.slice(0, 15).map(l => `  line ${l.line}: ${l.strategy} "${l.value}"`).join('\n');
  return `${what} not written: the profile uses locked locators, and these are not in the locked set ` +
    `(${allowed.sources.length ? allowed.sources.join(', ') : 'empty: no locators.json, plan elements or taught selectors'}):\n${list}\n` +
    'Use a locator from the plan\'s Elements or locators.json. For a new element: ask the user to add a test id or ' +
    'approve the locator, then teach it with teach_selector (or add it to locators.json) and try again.';
}

/** Hash of a plan's content without its review status and review comments (approving a plan does not change it). */
export function specHash(plan: string): string {
  const body = plan.replace(/\r\n/g, '\n').split(/^##\s+Review comments\s*$/m)[0]
    .split('\n')
    .filter(l => !/^[ \t]*(?:>[ \t]*)?\*{0,2}Status:?\*{0,2}/i.test(l))
    .join('\n').trim();
  return createHash('sha256').update(body).digest('hex').slice(0, 16);
}
