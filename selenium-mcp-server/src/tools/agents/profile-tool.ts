import { z } from 'zod';
import { BaseTool } from '../base.js';
import { Context } from '../../context.js';
import { ToolResult, ToolCategory } from '../../types.js';
import { getProfile, profileSummary, writeProfile, PROFILE_NAMES, PROFILES, type ProfileName } from '../../profile/profile.js';
import { audit } from '../../profile/audit.js';

const schema = z.object({
  set: z.enum(PROFILE_NAMES).optional()
    .describe('Switch the project to this profile (writes .selenium-agent.json). Only when the user asks for it.'),
  userRequest: z.string().optional()
    .describe('With set: the user\'s own words asking for the change (kept in the audit log).'),
});

const ORDER: Record<ProfileName, number> = { explore: 0, guided: 1, strict: 2 };

export class AgentProfileTool extends BaseTool {
  readonly name = 'agent_profile';
  readonly description = `Show or set the determinism profile: how much the agent may do on its own.

explore  (default) today's behaviour: plan review and Selenium's rules, nothing extra.
guided   a person approves intent: approved plans only, heals that change assertions or remove steps need the
         user's approval, tests need verify_test_stability (3 runs + fails-for-the-right-reason), audit log.
strict   CI-grade: no rule overrides, heals only change locators and waits, locked locators, 5 runs, a plan
         changed after approval blocks heals, the CI gate fails on anything unverified.

Call it without arguments at the start of a planner, generator or healer task to see which rules apply.
Switch profiles only when the user asks. Moving to a less strict profile is the user's decision: say what it turns off.`;
  readonly inputSchema = schema;
  readonly category: ToolCategory = 'agent';

  async execute(_context: Context, params: unknown): Promise<ToolResult> {
    const { set, userRequest } = this.parseParams(schema, params);
    let before;
    try {
      before = getProfile();
    } catch (err) {
      if (!set) return this.error((err as Error).message);
    }
    if (set) {
      if (!userRequest?.trim()) return this.error('Not changed: give the user\'s own words asking for this profile (userRequest). Switch only when the user asks.');
      const file = writeProfile(set);
      const after = getProfile();
      audit({ event: 'profile_changed', file, from: before?.name, to: set, userRequest: userRequest.slice(0, 300) }, { force: true });
      const looser = before && ORDER[set] < ORDER[before.name];
      return this.success(JSON.stringify({
        message: `Profile set to ${set}`,
        file,
        ...(looser ? { note: `Less strict than ${before!.name}: ${turnedOff(before!.name, set).join('; ')}.` } : {}),
        profile: profileSummary(after),
      }, null, 2), false);
    }
    return this.success(JSON.stringify({ profile: profileSummary(before!), settings: { ...before!, source: undefined, name: undefined } }, null, 2), false);
  }
}

function turnedOff(from: ProfileName, to: ProfileName): string[] {
  const a = PROFILES[from], b = PROFILES[to];
  const out: string[] = [];
  if (a.planApprovalRequired && !b.planApprovalRequired) out.push('the plan review can be skipped again');
  if (!a.allowRuleOverride && b.allowRuleOverride) out.push('rule overrides are allowed again');
  if (a.healPolicy !== b.healPolicy) out.push(`heal policy becomes ${b.healPolicy}`);
  if (a.locatorSource === 'locked' && b.locatorSource !== 'locked') out.push('locators are no longer locked');
  if (a.stabilityRuns > b.stabilityRuns) out.push(`stability runs ${a.stabilityRuns} → ${b.stabilityRuns}`);
  if (a.failCheck && !b.failCheck) out.push('no fails-for-the-right-reason check');
  if (a.specLock !== b.specLock) out.push(`spec lock ${a.specLock} → ${b.specLock}`);
  if (a.audit && !b.audit) out.push('no audit log');
  return out;
}
