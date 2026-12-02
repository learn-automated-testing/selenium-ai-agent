/**
 * Shared manifest types used by both generator and healer tools.
 * The test manifest bridges generator → healer: records everything
 * the healer needs to run tests without rediscovering the project.
 */

import nodePath from 'path';

export interface RunCommand {
  command: string;
  args: string[];
}

export interface TestManifestEntry {
  file: string;
  framework: string;
  createdAt: string;
  specFile?: string;
  /** The scenario of the plan this file implements, e.g. "1.2" (else found through the plan's "File:" line). */
  scenario?: string;
  /** Hash of the approved plan when the test was written (spec lock: see src/profile/locators.ts). */
  specHash?: string;
  /** Hash of the test file as last written by the generator or healer. */
  codeHash?: string;
  /** The last stability verification (verify_test_stability): only valid while codeHash matches the file. */
  verification?: TestVerification;
}

export interface TestVerification {
  /** Hash of the test file that was verified. */
  codeHash: string;
  passed: boolean;
  runs: number;
  greenRuns: number;
  /** Fails-for-the-right-reason check: mutants run, mutants that went red, or why it was skipped. */
  failCheck?: { mutants: number; caught: number; skipped?: string };
  profile: string;
  at: string;
}

export interface SeedTestEntry {
  file: string;
  framework: string;
  description: string;
  createdAt: string;
}

export interface TestManifest {
  version: 1;
  projectRoot: string;
  baseUrl: string;
  framework: string;
  runCommand: RunCommand | null;
  configFile: string | null;
  tests: TestManifestEntry[];
  seedTests?: SeedTestEntry[];
  /** junit (default) or allure: what the run command writes (see src/reporting/frameworks.ts). */
  reporting?: 'junit' | 'allure';
  updatedAt: string;
}

export interface SpecEntry {
  specFile: string;
  title: string;
  testFiles: string[];
  createdAt: string;
}

export interface SelectorValidationResult {
  selector: string;
  framework: string;
  valid: boolean;
  matchCount: number;
  suggestion?: string;
}

export const MANIFEST_FILENAME = '.test-manifest.json';

/**
 * The manifest lives in the project root and stores absolute paths. After a clone to another place (a CI runner,
 * a colleague's machine, another OS) those paths point nowhere: read them relative to where the manifest is now.
 * Paths outside the old project root are left alone.
 */
export function rebaseManifest(manifest: TestManifest, dir: string): TestManifest {
  const slash = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const oldRoot = manifest.projectRoot ? slash(manifest.projectRoot) : '';
  const here = slash(dir);
  if (!oldRoot || oldRoot === here) return manifest;
  const move = (file: string): string => {
    const f = slash(file);
    if (f !== oldRoot && !f.startsWith(`${oldRoot}/`)) return file;
    const rest = f.slice(oldRoot.length).replace(/^\//, '');
    return rest ? nodePath.join(dir, ...rest.split('/')) : dir;
  };
  return {
    ...manifest,
    projectRoot: dir,
    tests: (manifest.tests ?? []).map(t => ({ ...t, file: move(t.file) })),
    ...(manifest.seedTests ? { seedTests: manifest.seedTests.map(t => ({ ...t, file: move(t.file) })) } : {}),
  };
}

export async function readManifest(dir: string): Promise<TestManifest | null> {
  const fs = await import('fs/promises');
  const path = await import('path');
  const manifestPath = path.join(dir, MANIFEST_FILENAME);
  try {
    const content = await fs.readFile(manifestPath, 'utf-8');
    return rebaseManifest(JSON.parse(content) as TestManifest, dir);
  } catch {
    return null;
  }
}

export async function writeManifest(dir: string, manifest: TestManifest): Promise<string> {
  const fs = await import('fs/promises');
  const path = await import('path');
  const manifestPath = path.join(dir, MANIFEST_FILENAME);
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  return manifestPath;
}

export async function findManifest(startPath: string): Promise<TestManifest | null> {
  const fs = await import('fs/promises');
  const path = await import('path');

  // Walk up to the filesystem root: "/" on macOS and Linux, "C:\" (or "\\server\share\") on Windows.
  // The root is where dirname() stops changing; comparing with "/" looped forever on Windows.
  let dir = path.dirname(path.resolve(startPath));
  for (;;) {
    try {
      const content = await fs.readFile(path.join(dir, MANIFEST_FILENAME), 'utf-8');
      return rebaseManifest(JSON.parse(content) as TestManifest, dir);
    } catch { /* not found, keep walking */ }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
