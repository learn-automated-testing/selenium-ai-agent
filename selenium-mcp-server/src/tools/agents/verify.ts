import { z } from 'zod';
import path from 'path';
import { BaseTool } from '../base.js';
import { Context } from '../../context.js';
import { ToolResult, ToolCategory } from '../../types.js';
import { findManifest, writeManifest, type TestVerification } from '../../types/manifest.js';
import { singleFileArgs } from '../../reporting/frameworks.js';
import { runCommand, commandLine } from './healer.js';
import { getProfile, profileLine } from '../../profile/profile.js';
import { audit, contentHash } from '../../profile/audit.js';
import { assertionMutants, mutantPath, mutantsSupported } from '../../profile/mutants.js';

const schema = z.object({
  testPath: z.string().describe('Absolute path to the test file (it must be in .test-manifest.json: written with generator_write_test)'),
  runs: z.coerce.number().int().min(1).max(50).optional()
    .describe('Green runs in a row needed (default: the profile\'s stabilityRuns, at least 1)'),
  failCheck: z.boolean().optional()
    .describe('Also run assertion mutants that must go red (default: the profile\'s failCheck)'),
  timeout: z.coerce.number().optional().default(120000).describe('Timeout per run in milliseconds (default: 120000)'),
});

export interface RunOutcome { exitCode: number; stdout: string; stderr: string }
export type Runner = (command: string, args: string[], cwd: string, timeoutMs: number) => Promise<RunOutcome>;

export class VerifyTestStabilityTool extends BaseTool {
  readonly name = 'verify_test_stability';
  readonly description = `Prove a test is deterministic before it counts as done: no LLM involved, only test runs.

1. Stability: runs the test N times in a row (the profile's stabilityRuns). One red run means the test is flaky (or failing): it is not accepted.
2. Fails for the right reason: copies of the test with one expected value changed (an assertion mutant each) must go red.
   A mutant that stays green shows an assertion that checks nothing. Skipped for Java and C# (use PIT / Stryker.NET).

The result is stored in .test-manifest.json with the hash of the file: editing or healing the test makes it unverified
again. Under the guided and strict profiles, call it after every generator_write_test and healer_fix_test, and the
CI gate (npx selenium-ai-agent gate) fails for tests that are not verified. Needs the app under test to be reachable.`;
  readonly inputSchema = schema;
  readonly category: ToolCategory = 'agent';

  constructor(private readonly run: Runner = runCommand) {
    super();
  }

  async execute(_context: Context, params: unknown): Promise<ToolResult> {
    const { testPath, runs: runsParam, failCheck: failParam, timeout } = this.parseParams(schema, params);
    const fs = await import('fs/promises');
    const profile = getProfile();

    const manifest = await findManifest(testPath);
    const entry = manifest?.tests.find(t => path.resolve(t.file) === path.resolve(testPath));
    if (!manifest || !entry) return this.error(`${testPath} is not in a .test-manifest.json: write it with generator_write_test first.`);
    if (!manifest.runCommand) return this.error('The manifest has no runCommand: write the test again with generator_write_test and a runCommand.');

    let code: string;
    try { code = await fs.readFile(testPath, 'utf-8'); } catch { return this.error(`Cannot read ${testPath}.`); }
    const codeHash = contentHash(code);
    const runs = runsParam ?? Math.max(1, profile.stabilityRuns);
    const doFailCheck = failParam ?? profile.failCheck;
    const cmd = manifest.runCommand.command;
    const argsFor = (file: string) => [...manifest.runCommand!.args, ...singleFileArgs(manifest.framework, file, manifest.projectRoot)];
    const cwd = manifest.projectRoot;

    // Seed tests (login, fixtures) once, as healer_run_tests does.
    for (const seed of manifest.seedTests ?? []) {
      const r = await this.run(cmd, argsFor(seed.file), cwd, timeout);
      if (r.exitCode !== 0) return this.error(`Seed test ${seed.file} failed (exit ${r.exitCode}): fix it first.\n${tail(r.stdout + r.stderr)}`);
    }

    const runLog: Array<{ run: number; exitCode: number }> = [];
    const runOnce = async (n: number) => {
      const r = await this.run(cmd, argsFor(testPath), cwd, timeout);
      runLog.push({ run: n, exitCode: r.exitCode });
      return r;
    };

    // Run 1 first: a failing test is not flaky, it is failing. Then the mutants, then the remaining runs,
    // so the latest report on disk is from a real (not a mutant) run.
    const first = await runOnce(1);
    let red: RunOutcome | null = first.exitCode !== 0 ? first : null;

    let failCheck: TestVerification['failCheck'];
    const mutantResults: Array<{ line: number; changed: string; caught: boolean }> = [];
    if (!red && doFailCheck) {
      const supported = mutantsSupported(manifest.framework, testPath);
      const mutants = supported.ok ? assertionMutants(code, testPath) : [];
      if (!supported.ok) failCheck = { mutants: 0, caught: 0, skipped: supported.why };
      else if (!mutants.length) failCheck = { mutants: 0, caught: 0 };
      else {
        let caught = 0;
        for (const [i, m] of mutants.entries()) {
          const file = mutantPath(testPath, i + 1);
          try {
            await fs.writeFile(file, m.code);
            const r = await this.run(cmd, argsFor(file), cwd, timeout);
            const ok = r.exitCode !== 0;
            if (ok) caught++;
            mutantResults.push({ line: m.line, changed: m.after.slice(0, 160), caught: ok });
          } finally {
            await fs.rm(file, { force: true }).catch(() => undefined);
          }
        }
        failCheck = { mutants: mutants.length, caught };
      }
    }

    for (let n = 2; !red && n <= runs; n++) {
      const r = await runOnce(n);
      if (r.exitCode !== 0) red = r;
    }

    const greenRuns = runLog.filter(r => r.exitCode === 0).length;
    const failReasons: string[] = [];
    if (red) failReasons.push(greenRuns === 0 ? 'the test fails' : `flaky: red on run ${runLog.find(r => r.exitCode !== 0)!.run} after ${greenRuns} green`);
    if (failCheck && !failCheck.skipped) {
      if (failCheck.mutants === 0) failReasons.push('no assertion with an expected value to change: the test cannot show it fails for the right reason (add an assertion on what the user sees)');
      else if (failCheck.caught < failCheck.mutants) failReasons.push(`${failCheck.mutants - failCheck.caught} of ${failCheck.mutants} changed expected values stayed green: those assertions check nothing`);
    }
    const passed = failReasons.length === 0;

    const verification: TestVerification = {
      codeHash, passed, runs: runLog.length, greenRuns, ...(failCheck ? { failCheck } : {}), profile: profile.name, at: new Date().toISOString(),
    };
    // Re-read the manifest: a long verification may overlap another write.
    const fresh = await findManifest(testPath);
    const freshEntry = fresh?.tests.find(t => path.resolve(t.file) === path.resolve(testPath));
    if (fresh && freshEntry) {
      freshEntry.verification = verification;
      freshEntry.codeHash ??= codeHash;
      fresh.updatedAt = new Date().toISOString();
      await writeManifest(fresh.projectRoot, fresh);
    }
    const auditError = audit({ event: passed ? 'stability_verified' : 'stability_failed', file: testPath, hash: codeHash, runs: runLog.length, greenRuns, failCheck, reasons: failReasons });

    return this.success(JSON.stringify({
      message: passed ? 'Verified: the test is stable and fails for the right reason' : 'Not verified',
      file: testPath,
      profile: profileLine(profile),
      command: commandLine(cmd, argsFor(testPath)),
      passed,
      ...(failReasons.length ? { reasons: failReasons } : {}),
      runs: runLog,
      ...(failCheck ? { failCheck: { ...failCheck, mutants: mutantResults.length ? mutantResults : failCheck.mutants } } : {}),
      ...(red ? { output: tail(red.stdout + '\n' + red.stderr) } : {}),
      next: passed
        ? 'Done: the test counts as verified until the file changes.'
        : red && greenRuns > 0
          ? 'Find the condition the test does not wait for (not a sleep or a longer timeout), fix it with healer_fix_test, then verify again.'
          : red ? 'Run healer_debug_test to see why it fails. If the app is broken, report it instead of healing the test.'
            : 'Strengthen the assertions that stayed green (compare the exact text or value the user sees), then verify again.',
      ...(auditError ? { audit: auditError } : {}),
    }, null, 2), false);
  }
}

function tail(text: string, n = 3000): string {
  return text.length > n ? '...' + text.slice(-n) : text;
}
