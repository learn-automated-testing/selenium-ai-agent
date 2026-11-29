/**
 * Gates shared by the generator, the healer and the CI gate, so every path applies the same profile rules.
 */

import { checkPlanApproved, planStatus, type PlanCheck } from '../utils/plan-review.js';
import type { ActiveProfile } from './profile.js';
import type { TestManifestEntry } from '../types/manifest.js';

/**
 * The plan review under the profile. With planApprovalRequired, only "Status: approved" passes:
 * SELENIUM_MCP_PLAN_REVIEW=off, skipPlanReview and plans without a status line are not enough.
 */
export function checkPlanForProfile(content: string, where: string, skipPlanReview: boolean | undefined, profile: ActiveProfile): PlanCheck {
  if (!profile.planApprovalRequired) return checkPlanApproved(content, where, skipPlanReview);
  const status = planStatus(content);
  if (status === 'approved') return { ok: true, status };
  const base = checkPlanApproved(content, where, false);
  const why = status === null
    ? `The plan ${where} has no review status. The "${profile.name}" profile only generates tests from a plan marked approved: ` +
      'show it to the user, and after their approval call planner_approve_plan with their words.'
    : `${base.ok ? `The plan ${where} is not approved.` : base.message}`;
  return {
    ok: false,
    status,
    message: `${why}\nThe "${profile.name}" profile requires an approved plan: skipPlanReview and SELENIUM_MCP_PLAN_REVIEW=off do not apply.`,
  };
}

/** Is this test's stored verification still valid for its current content? */
export function verificationState(entry: TestManifestEntry, currentCodeHash: string | null, profile: ActiveProfile):
  { needed: boolean; ok: boolean; reason: string } {
  const needed = profile.stabilityRuns > 0 || profile.failCheck;
  if (!needed) return { needed, ok: true, reason: 'not required by the profile' };
  const v = entry.verification;
  if (!v) return { needed, ok: false, reason: 'never verified: run verify_test_stability' };
  if (currentCodeHash && v.codeHash !== currentCodeHash) return { needed, ok: false, reason: 'the file changed since it was verified: run verify_test_stability again' };
  if (!v.passed) return { needed, ok: false, reason: `the last verification failed (${v.greenRuns}/${v.runs} green${v.failCheck ? `, ${v.failCheck.caught}/${v.failCheck.mutants} mutants caught` : ''})` };
  if (v.runs < profile.stabilityRuns) return { needed, ok: false, reason: `verified with ${v.runs} runs, the profile needs ${profile.stabilityRuns}` };
  if (profile.failCheck && !v.failCheck) return { needed, ok: false, reason: 'verified without the fails-for-the-right-reason check' };
  return { needed, ok: true, reason: `verified: ${v.greenRuns}/${v.runs} green${v.failCheck ? (v.failCheck.skipped ? `, fail check skipped (${v.failCheck.skipped})` : `, ${v.failCheck.caught}/${v.failCheck.mutants} mutants caught`) : ''}` };
}

/** What to tell the agent after a test was written or healed under a profile that verifies tests. */
export function pendingVerificationNote(profile: ActiveProfile): string | undefined {
  if (profile.stabilityRuns <= 0 && !profile.failCheck) return undefined;
  const parts = [profile.stabilityRuns > 0 ? `${profile.stabilityRuns} green runs in a row` : '', profile.failCheck ? 'the fails-for-the-right-reason check' : ''].filter(Boolean);
  return `Not verified yet. The "${profile.name}" profile needs ${parts.join(' and ')}: call verify_test_stability with this file before reporting the test as done.`;
}
