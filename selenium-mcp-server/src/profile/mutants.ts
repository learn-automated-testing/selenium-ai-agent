/**
 * Fails for the right reason: a test that stays green when what it checks is changed does not test anything.
 *
 * A mutant is a copy of the test with one expected value in one assertion changed (a string gets a suffix, a
 * number changes). Only literal values inside the quotes change, so the mutant still compiles/parses: when it goes
 * red, it is because the assertion caught the change. Each mutant must go red; one that stays green shows an
 * assertion that checks nothing (or that is never reached).
 */

import path from 'path';

export const MUTATION_MARK = '__mutated__';

export interface Mutant {
  /** 1-based line of the assertion that was changed. */
  line: number;
  before: string;
  after: string;
  code: string;
}

const ASSERTION = /^\s*assert\b|\bassert\w*\s*\(|\bexpect\s*\(|\.should\b|\bAssert\.\w+\(|\bassertThat\(|\.to(?:Be|Equal|Have|Contain|Match)\w*\(|\bverify\w*\(/;
/** A wait that waits for an expected value is a check too: wait_for_cart(1, "$89.99"), text_to_be_present_in_element(..., "1 items"). */
const WAIT = /\bwait\w*\(|\.until\(|\bwaitUntil\(|\bwaitFor\w*\(/i;
/** Strings passed to a script are code, not expected values. */
const SCRIPT_CONTEXT = /(?:execute_script|executeScript|ExecuteScript|execute_async_script|executeAsyncScript)\(\s*$/;
const ROBOT_ASSERTION = /^\s{2,}(?:Page Should Contain|Element Should Contain|Element Text Should Be|Title Should Be|Should Be Equal(?: As \w+)?|Should Contain|Textfield Value Should Be|Location Should (?:Be|Contain)|Wait Until Page Contains|Wait Until Element Contains)\b/;
const STRING = /(['"])((?:\\.|(?!\1).)*)\1/g;
const NUMBER = /(?<![\w."'#-])(\d+)(?![\w."'])/g;
/** Strings that are locators, not expected values, by their shape... */
const LOCATORISH = /^(?:[#.\[]|\/\/|\(\/\/|(?:css|xpath|id|name|class|link|data-testid)[:=])/;
/** ...or by what comes right before them: By.ID, "x" / By.id("x") / $("x") / locator("x") / getByTestId("x"). */
const LOCATOR_CONTEXT = /(?:By\.\w+\s*,\s*|By\.\w+\(\s*|\$\$?\(\s*|locator\(\s*|querySelector\w*\(\s*|getBy\w+\(\s*|find_elements?\w*\(\s*)$/;

/** Languages whose mutant can run from a copy of the file. Compiled ones (Java, C#) need a rebuild with a duplicate class. */
export function mutantsSupported(framework: string, file: string): { ok: boolean; why?: string } {
  if (/java|csharp|kotlin|nunit|xunit|mstest|maven|gradle/i.test(framework) || /\.(java|cs|kt)$/i.test(file)) {
    return { ok: false, why: 'compiled language: a mutant copy would duplicate the test class; use the project\'s mutation tool (PIT, Stryker.NET) instead' };
  }
  return { ok: true };
}

function mutateLine(text: string, robot: boolean): string | null {
  if (robot) {
    if (!ROBOT_ASSERTION.test(text)) return null;
    const parts = text.split(/(\s{2,}|\t)/);
    const last = parts.length - 1;
    if (last < 2 || !parts[last].trim() || LOCATORISH.test(parts[last].trim())) return null;
    parts[last] = parts[last].replace(/\s*$/, m => MUTATION_MARK + m);
    return parts.join('');
  }
  const isWait = !ASSERTION.test(text) && WAIT.test(text);
  if (!ASSERTION.test(text) && !isWait) return null;
  // The last string that looks like an expected value (not a locator, not script code, not a separator such as
  // " ".join(...)), else the last stand-alone number.
  const strings = [...text.matchAll(STRING)]
    .filter(m => m[2] && m[2].trim() && !LOCATORISH.test(m[2]) && !LOCATOR_CONTEXT.test(text.slice(0, m.index!)) &&
      !SCRIPT_CONTEXT.test(text.slice(0, m.index!)) && !/^\s*\.\w+\(/.test(text.slice(m.index! + m[0].length)));
  // A wait without an expected value (visibility, clickable) checks nothing to mutate; and its timeout is no expected value.
  if (isWait && !strings.length) return null;
  if (strings.length) {
    const m = strings[strings.length - 1];
    const at = m.index! + m[0].length - 1;
    return text.slice(0, at) + MUTATION_MARK + text.slice(at);
  }
  const numbers = [...text.matchAll(NUMBER)];
  if (numbers.length) {
    const m = numbers[numbers.length - 1];
    return text.slice(0, m.index!) + String(Number(m[1]) + 1013) + text.slice(m.index! + m[0].length);
  }
  return null;
}

/** Up to `max` mutants, each changing one assertion's expected value. */
export function assertionMutants(code: string, file: string, max = 3): Mutant[] {
  const robot = /\.robot$/i.test(file);
  const lines = code.split('\n');
  const out: Mutant[] = [];
  for (let i = 0; i < lines.length && out.length < max; i++) {
    const mutated = mutateLine(lines[i], robot);
    if (mutated === null || mutated === lines[i]) continue;
    const copy = [...lines];
    copy[i] = mutated;
    out.push({ line: i + 1, before: lines[i].trim(), after: mutated.trim(), code: copy.join('\n') });
  }
  return out;
}

/** Where a mutant goes: next to the test, with a name the runner still picks up (test_x.py → test_x__mutant1.py). */
export function mutantPath(testPath: string, n: number): string {
  const dir = path.dirname(testPath);
  const base = path.basename(testPath);
  const dot = base.indexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  return path.join(dir, `${stem}__mutant${n}${ext}`);
}
