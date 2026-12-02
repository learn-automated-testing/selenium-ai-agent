/**
 * The audit log: one JSON line per decision the agent made or was refused, in .agent-audit.jsonl in the output
 * (project) folder. Written when the active profile has audit on (guided, strict). It answers "who approved this
 * test, and what did the AI change since?" without reading the chat.
 */

import { appendFileSync } from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { getOutputDir } from '../utils/paths.js';
import { getProfile } from './profile.js';

export const AUDIT_FILENAME = '.agent-audit.jsonl';

export type AuditEvent =
  | 'profile_changed'
  | 'plan_approved'
  | 'plan_changes_requested'
  | 'plan_reopened'
  | 'test_written'
  | 'test_refused'
  | 'heal_applied'
  | 'heal_refused'
  | 'rule_override_used'
  | 'plan_review_skipped'
  | 'stability_verified'
  | 'stability_failed';

export interface AuditEntry {
  event: AuditEvent;
  file?: string;
  /** sha256 of the file content involved (first 16 hex chars), to tie the entry to one version. */
  hash?: string;
  [key: string]: unknown;
}

export function contentHash(content: string): string {
  return createHash('sha256').update(content.replace(/\r\n/g, '\n')).digest('hex').slice(0, 16);
}

export function auditFilePath(dir = getOutputDir()): string {
  return path.join(dir, AUDIT_FILENAME);
}

/**
 * Append an entry when the profile has audit on (or `force`, for profile changes). Never throws: a failing
 * audit write is reported in the returned string, so the caller can show it, but it never loses the user's work.
 */
export function audit(entry: AuditEntry, opts: { dir?: string; force?: boolean } = {}): string | undefined {
  const dir = opts.dir ?? getOutputDir();
  let profileName = 'unknown';
  try {
    const p = getProfile(dir);
    profileName = p.name;
    if (!p.audit && !opts.force) return undefined;
  } catch {
    // A broken profile file: still log, the strict reading.
  }
  const line = JSON.stringify({ at: new Date().toISOString(), profile: profileName, ...entry });
  try {
    appendFileSync(auditFilePath(dir), line + '\n');
    return undefined;
  } catch (err) {
    return `Audit log not written (${(err as Error).message})`;
  }
}

/** Read the audit log (for the gate and tests). */
export async function readAudit(dir = getOutputDir()): Promise<Array<AuditEntry & { at: string; profile: string }>> {
  const fs = await import('fs/promises');
  try {
    const raw = await fs.readFile(auditFilePath(dir), 'utf-8');
    return raw.split('\n').filter(Boolean).map(l => JSON.parse(l));
  } catch {
    return [];
  }
}
