import { describe, it } from 'mocha';
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PlannerGeneratePlanTool } from './generate-plan.js';
import { planStatus, checkPlanApproved } from '../../utils/plan-review.js';

describe('planner_generate_plan', () => {
  it('saves the plan from parallel exploration as a draft, so the generator waits for a review', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridplan-'));
    const env = process.env.SELENIUM_MCP_OUTPUT_DIR;
    process.env.SELENIUM_MCP_OUTPUT_DIR = dir;
    try {
      const page = {
        url: 'https://shop.example/cart', title: 'Cart', depth: 0, elements: 3,
        forms: [{ action: '/checkout', method: 'post', fields: [{ name: 'email', type: 'email', required: true, label: 'Email' }] }],
        links: [{ href: '/', text: 'Home', isInternal: true }], interactiveElements: ['button "Checkout"'],
      };
      const coordinator = {
        getResult: () => ({ pages: [page] }),
        merge: () => ({ allWorkflows: [], duplicatesRemoved: 0, totalPages: 1, uniquePages: [page] }),
      };
      const context = { ensureGrid: async () => ({ coordinator }) } as never;
      const r = await new PlannerGeneratePlanTool().execute(context, { explorationIds: ['e1'], productName: 'Shop', filename: 'shop.md' });
      expect(r.isError).to.not.equal(true);
      expect(String(r.content)).to.include('as a draft');
      const plan = fs.readFileSync(path.join(dir, 'test-plans', 'shop.md'), 'utf8');
      expect(planStatus(plan)).to.equal('draft');
      expect(checkPlanApproved(plan, 'test-plans/shop.md').ok).to.equal(false);
    } finally {
      if (env === undefined) delete process.env.SELENIUM_MCP_OUTPUT_DIR; else process.env.SELENIUM_MCP_OUTPUT_DIR = env;
    }
  });
});
