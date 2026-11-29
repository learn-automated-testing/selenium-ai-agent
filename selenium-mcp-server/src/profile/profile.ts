/**
 * Determinism profiles: how much the agent may do on its own.
 *
 *   explore  today's behaviour (the default): the plan review and Selenium's rules as before, nothing extra.
 *   guided   a person approves the intent: plan approval always required, heals that change what a test checks
 *            need the user's approval, new and healed tests must pass stability reruns and the
 *            fails-for-the-right-reason check, spec drift is reported, everything goes into the audit log.
 *   strict   CI-grade: as guided, plus no rule overrides, heals may only change locators and waits, locators must
 *            come from the locked set, a spec changed since approval blocks, more reruns.
 *
 * The profile is read from .selenium-agent.json in the output (project) folder:
 *   { "profile": "strict", "overrides": { "stabilityRuns": 3 } }
 * SELENIUM_MCP_PROFILE (or --profile=) overrides the file's profile name.
 */

import { existsSync, readFileSync, statSync, writeFileSync } from 'fs';
import path from 'path';
import { getOutputDir } from '../utils/paths.js';

export const PROFILE_NAMES = ['explore', 'guided', 'strict'] as const;
export type ProfileName = (typeof PROFILE_NAMES)[number];

export type HealPolicy = 'free' | 'assertions-need-approval' | 'locators-only';
export type LocatorSource = 'any' | 'locked';
export type SpecLock = 'off' | 'warn' | 'block';

export interface ProfileSettings {
  /** The plan must be approved: SELENIUM_MCP_PLAN_REVIEW=off and skipPlanReview are ignored. */
  planApprovalRequired: boolean;
  /** allowRuleViolations may bypass Selenium's rules. */
  allowRuleOverride: boolean;
  healPolicy: HealPolicy;
  locatorSource: LocatorSource;
  /** Green runs in a row a new or healed test needs before it counts as verified (0: no verification needed). */
  stabilityRuns: number;
  /** The test must go red when what it checks is changed (assertion mutants). */
  failCheck: boolean;
  specLock: SpecLock;
  audit: boolean;
}

export const PROFILES: Record<ProfileName, ProfileSettings> = {
  explore: {
    planApprovalRequired: false,
    allowRuleOverride: true,
    healPolicy: 'free',
    locatorSource: 'any',
    stabilityRuns: 0,
    failCheck: false,
    specLock: 'off',
    audit: false,
  },
  guided: {
    planApprovalRequired: true,
    allowRuleOverride: true,
    healPolicy: 'assertions-need-approval',
    locatorSource: 'any',
    stabilityRuns: 3,
    failCheck: true,
    specLock: 'warn',
    audit: true,
  },
  strict: {
    planApprovalRequired: true,
    allowRuleOverride: false,
    healPolicy: 'locators-only',
    locatorSource: 'locked',
    stabilityRuns: 5,
    failCheck: true,
    specLock: 'block',
    audit: true,
  },
};

export const PROFILE_FILENAME = '.selenium-agent.json';

export interface ActiveProfile extends ProfileSettings {
  name: ProfileName;
  /** Where the profile came from: the config file, the environment, or the default. */
  source: string;
  /** Settings changed by "overrides" in the config file. */
  overridden: string[];
}

export interface ProfileFile {
  profile?: string;
  overrides?: Partial<ProfileSettings>;
}

const SETTING_CHECKS: Record<keyof ProfileSettings, (v: unknown) => boolean> = {
  planApprovalRequired: v => typeof v === 'boolean',
  allowRuleOverride: v => typeof v === 'boolean',
  healPolicy: v => v === 'free' || v === 'assertions-need-approval' || v === 'locators-only',
  locatorSource: v => v === 'any' || v === 'locked',
  stabilityRuns: v => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 50,
  failCheck: v => typeof v === 'boolean',
  specLock: v => v === 'off' || v === 'warn' || v === 'block',
  audit: v => typeof v === 'boolean',
};

export function isProfileName(v: unknown): v is ProfileName {
  return typeof v === 'string' && (PROFILE_NAMES as readonly string[]).includes(v);
}

export function profileFilePath(dir = getOutputDir()): string {
  return path.join(dir, PROFILE_FILENAME);
}

let cache: { file: string; mtimeMs: number; env: string | undefined; profile: ActiveProfile } | null = null;

/**
 * The active profile. Read on every call (cached until the file or SELENIUM_MCP_PROFILE changes), so a
 * profile switched by the user or by agent_profile applies to the next tool call. A broken config file
 * falls back to the strictest reading of what can be read: an unknown profile name is an error, not "explore".
 */
export function getProfile(dir = getOutputDir()): ActiveProfile {
  const file = profileFilePath(dir);
  const env = process.env.SELENIUM_MCP_PROFILE?.trim().toLowerCase() || undefined;
  let mtimeMs = -1;
  try { mtimeMs = existsSync(file) ? statSync(file).mtimeMs : -1; } catch { /* unreadable: treated as absent */ }
  if (cache && cache.file === file && cache.mtimeMs === mtimeMs && cache.env === env) return cache.profile;

  let parsed: ProfileFile = {};
  if (mtimeMs >= 0) {
    try {
      parsed = JSON.parse(readFileSync(file, 'utf-8')) as ProfileFile;
    } catch (err) {
      throw new Error(`${file} is not valid JSON (${(err as Error).message}). Fix it or remove it.`);
    }
  }
  const profile = resolveProfile(parsed, env, mtimeMs >= 0 ? file : undefined);
  cache = { file, mtimeMs, env, profile };
  return profile;
}

/** Build the active profile from a config file's content and the environment. */
export function resolveProfile(parsed: ProfileFile, env?: string, file?: string): ActiveProfile {
  const requested = env ?? parsed.profile ?? 'explore';
  if (!isProfileName(requested)) {
    const where = env ? 'SELENIUM_MCP_PROFILE' : file ?? PROFILE_FILENAME;
    throw new Error(`Unknown profile "${requested}" in ${where}. Use one of: ${PROFILE_NAMES.join(', ')}.`);
  }
  const settings: ProfileSettings = { ...PROFILES[requested] };
  const overridden: string[] = [];
  for (const [key, value] of Object.entries(parsed.overrides ?? {})) {
    const check = SETTING_CHECKS[key as keyof ProfileSettings];
    if (!check) throw new Error(`Unknown setting "${key}" in ${file ?? PROFILE_FILENAME} overrides. Known: ${Object.keys(SETTING_CHECKS).join(', ')}.`);
    if (!check(value)) throw new Error(`Invalid value ${JSON.stringify(value)} for "${key}" in ${file ?? PROFILE_FILENAME} overrides.`);
    (settings as unknown as Record<string, unknown>)[key] = value;
    overridden.push(key);
  }
  const source = env ? 'SELENIUM_MCP_PROFILE' : file ? file : 'default (no .selenium-agent.json)';
  return { name: requested, source, overridden, ...settings };
}

/** Write the profile file (keeping its overrides unless replaced). Returns the file written. */
export function writeProfile(name: ProfileName, overrides?: Partial<ProfileSettings>, dir = getOutputDir()): string {
  const file = profileFilePath(dir);
  let current: ProfileFile = {};
  try { current = JSON.parse(readFileSync(file, 'utf-8')) as ProfileFile; } catch { /* new file */ }
  const next: ProfileFile = { profile: name, ...(overrides ?? current.overrides ? { overrides: overrides ?? current.overrides } : {}) };
  resolveProfile(next, undefined, file); // validate before writing
  writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
  cache = null;
  return file;
}

/** One line for tool results, so the agent and the user always see which rules apply. */
export function profileLine(p: ActiveProfile): string {
  return `${p.name}${p.overridden.length ? ` (overrides: ${p.overridden.join(', ')})` : ''}`;
}

/** What the profile means for the agent, in plain words (tool results, agent_profile). */
export function profileSummary(p: ActiveProfile): { name: string; source: string; rules: string[] } {
  const rules: string[] = [];
  rules.push(p.planApprovalRequired
    ? 'Tests only from a plan marked approved (no skipping the review).'
    : 'Plan review as configured (on by default; SELENIUM_MCP_PLAN_REVIEW=off or skipPlanReview turn it off).');
  rules.push(p.allowRuleOverride
    ? "Selenium's rules block errors; allowRuleViolations can override when the user asks."
    : "Selenium's rules block errors; no overrides.");
  rules.push({
    'free': 'Heals may change anything.',
    'assertions-need-approval': "Heals that change assertions or remove steps need the user's approval (userApproval).",
    'locators-only': 'Heals may only change locators and waits; other code needs the user\'s approval, assertions and steps never.',
  }[p.healPolicy]);
  if (p.locatorSource === 'locked') rules.push("Locators only from locators.json, the plan's Elements or teach_selector.");
  if (p.stabilityRuns > 0 || p.failCheck) {
    rules.push(`New and healed tests need verify_test_stability: ${[p.stabilityRuns > 0 ? `${p.stabilityRuns} green runs` : '', p.failCheck ? 'fails-for-the-right-reason check' : ''].filter(Boolean).join(' + ')}.`);
  }
  if (p.specLock !== 'off') rules.push(`A plan changed after its tests were written: ${p.specLock === 'block' ? 'heals blocked, the gate fails' : 'reported'}.`);
  if (p.audit) rules.push('Every decision goes into .agent-audit.jsonl.');
  return { name: profileLine(p), source: p.source, rules };
}

/** For tests: forget the cached profile. */
export function resetProfileCache(): void {
  cache = null;
}
