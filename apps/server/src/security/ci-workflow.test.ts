import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

// Guards the workflows: they run code from pull requests, so no secrets, a read-only token, GitHub's own runners
// only, and every action pinned to a commit.
const WORKFLOWS = path.resolve(import.meta.dirname, '../../../../.github/workflows');

interface Step {
  uses?: string;
  with?: Record<string, unknown>;
}
interface Job {
  uses?: string;
  permissions?: unknown;
  'runs-on'?: string;
  'timeout-minutes'?: number;
  strategy?: { matrix?: { os?: string[] } };
  steps?: Step[];
}
interface Workflow {
  on: unknown;
  permissions?: unknown;
  jobs: Record<string, Job>;
}

// `on:` may be one event name, a list of names or a map.
function eventsOf(on: unknown): string[] {
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) return on.map(String);
  return on && typeof on === 'object' ? Object.keys(on) : [];
}

const workflows = readdirSync(WORKFLOWS)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => {
    const text = readFileSync(path.join(WORKFLOWS, name), 'utf8');
    return { name, text, workflow: parseYaml(text) as Workflow };
  });

describe('CI workflows', () => {
  it('has the CI workflow', () => {
    expect(workflows.map((w) => w.name)).toContain('ci.yml');
  });

  describe.each(workflows)('$name', ({ text, workflow }) => {
    const jobs = Object.values(workflow.jobs);

    it('never runs with pull_request_target, workflow_run or secrets', () => {
      // Both events run in the base repo's context, with its token, for code from a fork.
      expect(eventsOf(workflow.on)).not.toContain('pull_request_target');
      expect(eventsOf(workflow.on)).not.toContain('workflow_run');
      expect(text).not.toMatch(/\bsecrets\s*[.[]|\bsecrets:\s*inherit/);
    });

    it('gives the token read access to the contents only', () => {
      expect(workflow.permissions).toEqual({ contents: 'read' });
      for (const job of jobs) {
        if (job.permissions !== undefined) expect(job.permissions).toEqual({ contents: 'read' });
      }
    });

    it("runs on GitHub's runners, with a timeout", () => {
      for (const job of jobs) {
        const systems =
          job['runs-on'] === '${{ matrix.os }}' ? job.strategy?.matrix?.os : [job['runs-on']];
        expect(systems?.length).toBeGreaterThan(0);
        for (const system of systems ?? []) expect(system).toMatch(/^(ubuntu|windows|macos)-/);
        expect(job['timeout-minutes']).toBeGreaterThan(0);
      }
    });

    it('leaves no token in .git/config after checkout', () => {
      const checkouts = jobs.flatMap((job) =>
        (job.steps ?? []).filter((step) => step.uses?.startsWith('actions/checkout@')),
      );
      for (const step of checkouts) expect(step.with?.['persist-credentials']).toBe(false);
    });

    it('pins every action to a full commit SHA', () => {
      const uses = jobs.flatMap((job) => [
        ...(job.uses ? [job.uses] : []),
        ...(job.steps ?? []).flatMap((step) => (step.uses ? [step.uses] : [])),
      ]);
      expect(uses.filter((ref) => !/@[0-9a-f]{40}$/.test(ref))).toEqual([]);
    });
  });
});
