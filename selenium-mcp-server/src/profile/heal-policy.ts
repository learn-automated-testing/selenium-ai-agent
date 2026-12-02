/**
 * What did a heal change? The healer may fix how a test finds the page (locators, waits). Changing what a test
 * checks (assertions, expected values) or what it does (steps) changes the test's meaning: that can make a broken
 * app look green. The heal policy of the active profile decides which kinds a heal may contain.
 *
 * The classification is line based, for every language the agent writes (Python, Java, C#, JS/TS, Robot):
 * lines removed and lines added are compared after "masking" locators and wait timeouts. When the masked lines
 * are the same, only locators (or timeouts) changed. Lines are grouped as wait, assertion, step (an action on the
 * page) or other, and compared per group. Reordered lines are not detected (the multiset stays the same).
 */

import type { HealPolicy } from './profile.js';

export type ChangeKind =
  | 'locator'       // a locator changed, nothing else on the line
  | 'wait'          // a wait added, removed or changed (timeout raises are checked by Selenium's rules); a wait for an
                    // expected value ("1 items") whose value changes or goes is an assertion
  | 'assertion'     // an assertion or expected value added, removed or changed
  | 'step-removed'  // an action on the page removed (click, type, navigate, ...)
  | 'step-added'    // an action on the page added
  | 'import'        // imports, Robot settings
  | 'cosmetic'      // whitespace, comments, blank lines
  | 'other';        // anything else (helpers, variables, logic)

export interface Change {
  kind: ChangeKind;
  /** 1-based line in the old file (removed) or the new file (added). */
  line: number;
  side: 'removed' | 'added' | 'changed';
  text: string;
}

const STRING = String.raw`(['"\x60])(?:\\.|(?!\1).)*\1`;

const LOCATOR_PATTERNS: RegExp[] = [
  // Python tuples and calls: By.ID, "x" / By.CSS_SELECTOR, 'x'
  new RegExp(String.raw`By\.\w+\s*,\s*` + STRING, 'g'),
  // Java, C#, JS: By.id("x"), By.CssSelector("x"), By.css('x')
  new RegExp(String.raw`By\.\w+\(\s*` + STRING + String.raw`\s*\)`, 'g'),
  // Selenium 3 Python: find_element_by_id("x")
  new RegExp(String.raw`find_elements?_by_\w+\(\s*` + STRING + String.raw`\s*\)`, 'g'),
  // Playwright / WebdriverIO / DOM: .locator('x'), $('x'), $$('x'), querySelector('x'), getByTestId('x')
  new RegExp(String.raw`\.locator\(\s*` + STRING + String.raw`\s*\)`, 'g'),
  new RegExp(String.raw`\$\$?\(\s*` + STRING + String.raw`\s*\)`, 'g'),
  new RegExp(String.raw`querySelector(?:All)?\(\s*` + STRING + String.raw`\s*\)`, 'g'),
  new RegExp(String.raw`getBy(?:TestId|Role|Label|Placeholder|Text|AltText|Title)\(\s*` + STRING, 'g'),
  // Strings that are selectors on their own: '#id', '.class', '[data-testid=x]', '//xpath', 'css=...'
  new RegExp(String.raw`(['"\x60])(?:[#.\[]|//|\(//|(?:css|xpath|id|name|class|link|dom|data-testid)[:=])(?:\\.|(?!\1).)*\1`, 'g'),
  // Robot Framework locators: id=x  css:x  xpath=//x  (up to the next double space or end)
  /\b(?:id|css|xpath|name|class|link|partial link|tag|dom|data-testid)[:=]\S+/g,
  /(?<=\s{2}|\t)\/\/\S+/g,
  // Test-id helpers in a seed or page object: tid("x"), test_id('x'), byTestId("x")
  new RegExp(String.raw`\b(?:tid|testid|test_id|by_test_id|byTestId|testId)\(\s*` + STRING + String.raw`\s*\)`, 'gi'),
];

const TIMEOUT_PATTERNS: Array<[RegExp, string]> = [
  [/WebDriverWait\(\s*([\w.]+)\s*,\s*[\d.]+/g, 'WebDriverWait($1, <T>'],
  [/new WebDriverWait\(\s*([\w.]+)\s*,\s*(?:Duration\.ofSeconds|TimeSpan\.From\w+)\(\s*[\d.]+\s*\)/g, 'new WebDriverWait($1, <T>'],
  [/\b(Duration\.of\w+|TimeSpan\.From\w+)\(\s*[\d.]+\s*\)/g, '<T>'],
  [/\btimeout(?:Ms|_ms|Msg)?\s*[:=]\s*[\d.]+\s*\w*/gi, 'timeout=<T>'],
];

/** The line with its locators and wait timeouts replaced by placeholders. */
export function maskLine(line: string): string {
  let out = line.trim();
  // Selenium 3 → 4 is a locator-only change: find_element_by_id("q") = find_element(By.ID, "q"),
  // findElementById("q") = findElement(By.id("q")), FindElementById("q") = FindElement(By.Id("q")).
  out = out
    .replace(new RegExp(String.raw`\bfind_(elements?)_by_\w+\(\s*` + STRING.replace(/\\1/g, '\\2') + String.raw`\s*\)`, 'g'), 'find_$1(<LOC>)')
    .replace(new RegExp(String.raw`\b([fF]ind)(Elements?)By\w+\(\s*` + STRING.replace(/\\1/g, '\\3') + String.raw`\s*\)`, 'g'), '$1$2(<LOC>)');
  for (const re of LOCATOR_PATTERNS) out = out.replace(re, '<LOC>');
  for (const [re, by] of TIMEOUT_PATTERNS) out = out.replace(re, by);
  // (By.ID, "x") and tid("x") are the same kind of argument: a locator, with or without a tuple around it.
  // shop.click((By.ID, "x")) = shop.click(tid("x")); find_element(*tid("x")) = find_element(By.ID, "x").
  out = out.replace(/\(\s*\(\s*<LOC>\s*\)\s*\)/g, '(<LOC>)').replace(/\*\s*<LOC>/g, '<LOC>');
  return out.replace(/\s+/g, ' ');
}

/** The masked line with its remaining literals (expected values: texts, counts, prices) replaced too. */
function valueMask(masked: string): string {
  return masked.replace(new RegExp(STRING, 'g'), '<V>').replace(/(?<![\w.<])-?\d+(?:\.\d+)?\b/g, '<V>');
}

/** Does this wait carry an expected value (a text, count or price it waits for)? Then it checks something. */
function waitsForValue(l: { masked: string }): boolean {
  return valueMask(l.masked) !== l.masked;
}

const COMMENT = /^(#|\/\/|\/\*|\*|\*\/|"""|''')/;
const IMPORT = /^(import\s|from\s+\S+\s+import\s|using\s+[\w.]+;|package\s|const\s+.*=\s*require\(|.*\brequire\(\s*['"][^'"]+['"]\s*\);?$|\*\*\*\s*Settings|Library\s|Resource\s|Suite Setup|Suite Teardown)/;
const WAIT = /WebDriverWait|\.until\(|expected_conditions|\bEC\.|ExpectedConditions|\bwaitFor\w*\(|\bwait_for\w*\(|\bwaitUntil\(|Wait Until|\.wait\(|implicitly_wait|implicitlyWait|ImplicitWait/;
const ASSERTION = /^\s*assert\b|\bassert\w*\s*\(|\bexpect\s*\(|\.should\b|\bAssert\.|\bassertThat\(|\.to(?:Be|Equal|Have|Contain|Match)\w*\(|\bShould\s|\bShould Be\b|Should Contain|Should Not|Page Should|Element Should|Title Should|Location Should|Textfield Should|Checkbox Should|List Should|\bverify\w*\(|\bVerify\s/;
const ACTION = /\.click\(|\bclick\(|send_keys\(|sendKeys\(|SendKeys\(|\.clear\(|\.Clear\(|\.submit\(|\.Submit\(|select_by_\w+\(|selectBy\w+\(|SelectBy\w+\(|\bdriver\.get\(|\.Navigate\(\)|\.navigate\(\)|\.GoToUrl\(|browser\.url\(|\.goto\(|\.fill\(|\.type\(|\.check\(|\.uncheck\(|\.hover\(|\.dblclick\(|\.doubleClick\(|\.setValue\(|\.addValue\(|\.perform\(|drag_and_drop|dragAndDrop|\.press\(|^\s*(?:Click Element|Click Button|Click Link|Click|Input Text|Input Password|Select From List\w*|Select Checkbox|Unselect Checkbox|Go To|Press Keys|Submit Form|Choose File|Mouse Over|Drag And Drop|Open Browser)\b/;

type Group = 'wait' | 'assertion' | 'step' | 'import' | 'cosmetic' | 'other';

function groupOf(line: string): Group {
  const t = line.trim();
  if (!t || COMMENT.test(t)) return 'cosmetic';
  if (IMPORT.test(t)) return 'import';
  if (WAIT.test(t)) return 'wait';
  if (ASSERTION.test(t)) return 'assertion';
  if (ACTION.test(t)) return 'step';
  return 'other';
}

interface Line { text: string; line: number; group: Group; masked: string }

/** Lines of `a` not in `b`, as a multiset (trimmed, whitespace-collapsed). */
function minus(a: Line[], b: Line[]): Line[] {
  const counts = new Map<string, number>();
  for (const l of b) counts.set(norm(l.text), (counts.get(norm(l.text)) ?? 0) + 1);
  const out: Line[] = [];
  for (const l of a) {
    const k = norm(l.text);
    const n = counts.get(k) ?? 0;
    if (n > 0) counts.set(k, n - 1); else out.push(l);
  }
  return out;
}

function norm(s: string): string {
  return s.trim().replace(/\s+/g, ' ');
}

function lines(code: string): Line[] {
  return code.replace(/\r\n/g, '\n').split('\n').map((text, i) => ({ text, line: i + 1, group: groupOf(text), masked: maskLine(text) }));
}

/** Classify what changed between the current test and the healed one. */
export function classifyHeal(oldCode: string, newCode: string): Change[] {
  const before = lines(oldCode);
  const after = lines(newCode);
  const removed = minus(before, after);
  const added = minus(after, before);
  const changes: Change[] = [];

  // Pair removed and added lines that are the same once locators and timeouts are masked: a locator (or timeout) change.
  const unpairedAdded = [...added];
  const unpairedRemoved: Line[] = [];
  for (const r of removed) {
    const i = unpairedAdded.findIndex(a => a.masked === r.masked && a.group === r.group);
    if (i >= 0) {
      const a = unpairedAdded.splice(i, 1)[0];
      changes.push({ kind: r.group === 'wait' ? 'wait' : r.group === 'cosmetic' ? 'cosmetic' : r.group === 'import' ? 'import' : 'locator', line: a.line, side: 'changed', text: a.text.trim() });
    } else {
      unpairedRemoved.push(r);
    }
  }

  // A wait that waits for an expected value ("1 items", "$89.99") is a check: changing or removing that value changes
  // what the test checks, just like an assertion. wait_for_cart(1, "$89.99") -> wait_for_cart(0, "$0.00") is an
  // expected value, not a wait.
  const stillRemoved: Line[] = [];
  for (const r of unpairedRemoved) {
    if (r.group !== 'wait' || !waitsForValue(r)) { stillRemoved.push(r); continue; }
    const i = unpairedAdded.findIndex(a => a.group === 'wait' && valueMask(a.masked) === valueMask(r.masked));
    if (i >= 0) {
      const a = unpairedAdded.splice(i, 1)[0];
      changes.push({ kind: 'assertion', line: a.line, side: 'changed', text: a.text.trim() });
    } else {
      changes.push({ kind: 'assertion', line: r.line, side: 'removed', text: r.text.trim() });
    }
  }
  unpairedRemoved.length = 0;
  unpairedRemoved.push(...stillRemoved);

  const kindFor = (l: Line, side: 'removed' | 'added'): ChangeKind => {
    switch (l.group) {
      case 'cosmetic': return 'cosmetic';
      case 'import': return 'import';
      case 'wait': return 'wait';
      case 'assertion': return 'assertion';
      case 'step': return side === 'removed' ? 'step-removed' : 'step-added';
      default: return 'other';
    }
  };
  for (const r of unpairedRemoved) changes.push({ kind: kindFor(r, 'removed'), line: r.line, side: 'removed', text: r.text.trim() });
  for (const a of unpairedAdded) changes.push({ kind: kindFor(a, 'added'), line: a.line, side: 'added', text: a.text.trim() });
  return changes.sort((x, y) => x.line - y.line);
}

export interface HealDecision {
  ok: boolean;
  /** The change kinds that needed the user's approval and got it. */
  approvedKinds: ChangeKind[];
  /** The changes that are refused (empty when ok). */
  refused: Change[];
  message?: string;
}

const NEEDS_APPROVAL: Record<HealPolicy, ChangeKind[]> = {
  'free': [],
  'assertions-need-approval': ['assertion', 'step-removed'],
  'locators-only': ['other'],
};
/** Never allowed by the policy, not even with the user's approval: change the plan and regenerate instead. */
const NEVER: Record<HealPolicy, ChangeKind[]> = {
  'free': [],
  'assertions-need-approval': [],
  'locators-only': ['assertion', 'step-removed', 'step-added'],
};

const KIND_TEXT: Record<ChangeKind, string> = {
  'locator': 'locator', 'wait': 'wait', 'assertion': 'assertion / expected value', 'step-removed': 'removed step',
  'step-added': 'added step', 'import': 'import', 'cosmetic': 'cosmetic', 'other': 'other code',
};

function describe(changes: Change[]): string {
  return changes.slice(0, 15).map(c => `  line ${c.line} (${c.side}, ${KIND_TEXT[c.kind]}): ${c.text.slice(0, 120)}`).join('\n') +
    (changes.length > 15 ? `\n  ... and ${changes.length - 15} more` : '');
}

/** May this heal be written under the policy? `approval` is the user's own words approving it. */
export function checkHealPolicy(policy: HealPolicy, changes: Change[], approval?: string): HealDecision {
  const never = changes.filter(c => NEVER[policy].includes(c.kind));
  if (never.length) {
    return {
      ok: false, approvedKinds: [], refused: never,
      message:
        `Fix not written: the heal policy "${policy}" (profile) lets a heal change only locators and waits. This fix changes what the test checks or does:\n${describe(never)}\n` +
        'If the app is broken, report it: do not heal the test. If the expected behaviour really changed, update the test plan ' +
        '(planner_save_plan), have the user approve it, and generate the test again with generator_write_test.',
    };
  }
  const gated = changes.filter(c => NEEDS_APPROVAL[policy].includes(c.kind));
  if (!gated.length) return { ok: true, approvedKinds: [], refused: [] };
  if (approval?.trim()) {
    return { ok: true, approvedKinds: [...new Set(gated.map(c => c.kind))], refused: [] };
  }
  return {
    ok: false, approvedKinds: [], refused: gated,
    message:
      `Fix not written: under the heal policy "${policy}" (profile) this fix needs the user's approval, because it changes more than locators and waits:\n${describe(gated)}\n` +
      'Show these lines to the user and explain why the test (not the app) is wrong. Only if the user approves it in the chat, ' +
      'call healer_fix_test again with their words as "userApproval". If the app is broken, report it instead of healing the test.',
  };
}

/** Counts per kind, for tool results and the audit log. */
export function summarize(changes: Change[]): Partial<Record<ChangeKind, number>> {
  const out: Partial<Record<ChangeKind, number>> = {};
  for (const c of changes) out[c.kind] = (out[c.kind] ?? 0) + 1;
  return out;
}
