/**
 * The CI gate: `npx selenium-ai-agent gate`. No LLM, no browser tools: it reads .test-manifest.json, the plans and
 * the test files, and fails the build when a test is not what was approved and verified:
 *
 *   - the plan the test implements is no longer approved, or changed since the test was written (spec lock)
 *   - the test file changed outside the agent since it was last written or healed
 *   - the test is not verified (verify_test_stability) for its current content, when the profile requires it
 *   - the test breaks Selenium's official rules, or (strict) uses locators outside the locked set
 *
 * With --run it then runs the suite once with the manifest's run command: plain test execution, deterministic.
 */

import path from 'path';
import { readManifest, type TestManifest } from '../types/manifest.js';
import { planStatus } from '../utils/plan-review.js';
import { checkSeleniumRules } from '../tools/agents/selenium-rules.js';
import { findSpec } from '../tools/agents/spec.js';
import { getProfile, profileLine, type ActiveProfile } from './profile.js';
import { contentHash } from './audit.js';
import { verificationState } from './gates.js';
import { loadAllowedLocators, specHash, unlockedLocators } from './locators.js';

export type Level = 'ok' | 'warn' | 'fail';

export interface GateCheck { check: string; level: Level; detail: string }
export interface GateTest { file: string; level: Level; checks: GateCheck[] }
export interface GateReport { profile: string; manifest: string | null; level: Level; tests: GateTest[]; problems: string[] }

const worst = (levels: Level[]): Level => levels.includes('fail') ? 'fail' : levels.includes('warn') ? 'warn' : 'ok';

export async function runGate(dir: string, profile: ActiveProfile = getProfile(dir)): Promise<GateReport> {
  const fs = await import('fs/promises');
  const manifest: TestManifest | null = await readManifest(dir);
  const problems: string[] = [];
  if (!manifest) {
    return { profile: profileLine(profile), manifest: null, level: 'fail', tests: [], problems: [`No .test-manifest.json in ${dir}: nothing to check. Generate tests with generator_write_test, or pass the project folder.`] };
  }
  if (!manifest.tests.length) problems.push('The manifest lists no tests.');
  const strictness = (strictLevel: Level, guidedLevel: Level): Level =>
    profile.name === 'strict' ? strictLevel : profile.name === 'guided' ? guidedLevel : 'warn';

  const tests: GateTest[] = [];
  for (const entry of manifest.tests) {
    const checks: GateCheck[] = [];
    const file = path.isAbsolute(entry.file) ? entry.file : path.join(manifest.projectRoot, entry.file);
    let code: string | null = null;
    try { code = await fs.readFile(file, 'utf-8'); } catch { /* missing */ }
    if (code === null) {
      tests.push({ file: entry.file, level: 'fail', checks: [{ check: 'file', level: 'fail', detail: 'missing: listed in the manifest but not on disk' }] });
      continue;
    }
    const hash = contentHash(code);

    // The plan: still approved, unchanged since the test was written.
    let plan: string | undefined;
    if (entry.specFile) {
      const spec = await findSpec(entry.specFile).catch(() => null);
      if (!spec) {
        checks.push({ check: 'plan', level: strictness('fail', 'fail'), detail: `${entry.specFile} not found` });
      } else {
        plan = spec.content;
        const status = planStatus(spec.content);
        checks.push(status === 'approved'
          ? { check: 'plan', level: 'ok', detail: `${path.basename(spec.file)} approved` }
          : { check: 'plan', level: profile.planApprovalRequired ? 'fail' : 'warn', detail: `${path.basename(spec.file)} is ${status ?? 'without a review status'}` });
        if (entry.specHash && profile.specLock !== 'off') {
          const same = specHash(spec.content) === entry.specHash;
          checks.push(same
            ? { check: 'spec lock', level: 'ok', detail: 'plan unchanged since the test was written' }
            : { check: 'spec lock', level: profile.specLock === 'block' ? 'fail' : 'warn', detail: 'the plan changed since the test was written: regenerate the test from the approved plan' });
        }
      }
    } else {
      checks.push({ check: 'plan', level: profile.planApprovalRequired ? 'fail' : 'warn', detail: 'no plan linked to this test' });
    }

    // The file as the agent last wrote it.
    if (entry.codeHash) {
      checks.push(entry.codeHash === hash
        ? { check: 'content', level: 'ok', detail: 'as last written by the generator or healer' }
        : { check: 'content', level: strictness('fail', 'warn'), detail: 'changed outside the agent since it was last written: review the change, then verify the test again' });
    }

    // Verified for this content.
    const v = verificationState(entry, hash, profile);
    if (v.needed) checks.push({ check: 'verified', level: v.ok ? 'ok' : 'fail', detail: v.reason });

    // Selenium's rules.
    const violations = checkSeleniumRules(code, entry.framework || manifest.framework, file);
    const errors = violations.filter(x => x.severity === 'error');
    checks.push(errors.length
      ? { check: 'selenium rules', level: profile.name === 'explore' ? 'warn' : 'fail', detail: errors.slice(0, 3).map(x => `line ${x.line}: ${x.rule}`).join('; ') + (errors.length > 3 ? ` (+${errors.length - 3})` : '') }
      : { check: 'selenium rules', level: 'ok', detail: violations.length ? `${violations.length} warning(s)` : 'no findings' });

    if (profile.locatorSource === 'locked') {
      const allowed = await loadAllowedLocators({ plan, dir });
      const missing = unlockedLocators(code, allowed);
      checks.push(missing.length
        ? { check: 'locked locators', level: 'fail', detail: missing.slice(0, 3).map(m => `line ${m.line}: ${m.value}`).join('; ') + (missing.length > 3 ? ` (+${missing.length - 3})` : '') }
        : { check: 'locked locators', level: 'ok', detail: 'all from the locked set' });
    }

    tests.push({ file: entry.file, level: worst(checks.map(c => c.level)), checks });
  }

  const level = worst([...tests.map(t => t.level), ...(problems.length && !manifest.tests.length ? ['fail' as Level] : [])]);
  return { profile: profileLine(profile), manifest: path.join(dir, '.test-manifest.json'), level, tests, problems };
}

const MARK: Record<Level, string> = { ok: 'PASS', warn: 'WARN', fail: 'FAIL' };

export function formatGate(report: GateReport, root?: string): string {
  const lines = [`Selenium AI Agent gate — profile: ${report.profile}`, ''];
  for (const p of report.problems) lines.push(`  ${p}`);
  for (const t of report.tests) {
    lines.push(`${MARK[t.level]}  ${root ? path.relative(root, t.file) || t.file : t.file}`);
    for (const c of t.checks.filter(c => c.level !== 'ok')) lines.push(`      ${MARK[c.level]} ${c.check}: ${c.detail}`);
  }
  const counts = { ok: 0, warn: 0, fail: 0 };
  for (const t of report.tests) counts[t.level]++;
  lines.push('', `${report.tests.length} test(s): ${counts.ok} pass, ${counts.warn} warn, ${counts.fail} fail — gate ${report.level === 'fail' ? 'FAILED' : 'passed'}`);
  return lines.join('\n');
}
