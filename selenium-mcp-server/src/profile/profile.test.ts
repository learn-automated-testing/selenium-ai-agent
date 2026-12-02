import { describe, it, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveProfile, getProfile, resetProfileCache, writeProfile, profileSummary } from './profile.js';
import { classifyHeal, checkHealPolicy, summarize } from './heal-policy.js';
import { extractLocators, loadAllowedLocators, unlockedLocators, planElementLocators, specHash } from './locators.js';
import { assertionMutants, mutantPath, mutantsSupported } from './mutants.js';
import { readAudit } from './audit.js';
import { runGate } from './ci-gate.js';
import { GeneratorWriteTestTool } from '../tools/agents/generator.js';
import { HealerFixTestTool } from '../tools/agents/healer.js';
import { VerifyTestStabilityTool, type Runner } from '../tools/agents/verify.js';
import { AgentProfileTool } from '../tools/agents/profile-tool.js';
import { readManifest, findManifest, rebaseManifest } from '../types/manifest.js';

const ctx = { generatorFramework: undefined, clearRecording: () => undefined } as never;

// The demo shop test: add an item, check the cart.
const TEST = [
  'from selenium.webdriver.common.by import By',
  'from selenium.webdriver.support.ui import WebDriverWait',
  'from selenium.webdriver.support import expected_conditions as EC',
  '',
  'def test_add_to_cart(driver):',
  '    driver.get("https://shop.test")',
  '    driver.find_element(By.ID, "add-3").click()',
  '    cart = WebDriverWait(driver, 5).until(EC.visibility_of_element_located((By.CSS_SELECTOR, "[data-testid=\'cart\']")))',
  '    assert cart.text == "1 items"',
  '',
].join('\n');

const PLAN = (status = 'approved') => [
  '# Shopping cart', '', `**Status:** ${status} — test`, '', '## Application Overview', '', 'A shop.', '',
  '## Elements', '', '| Element | Locator |', '|---|---|', '| Add to cart 3 | `#add-3` |', "| Cart | `[data-testid='cart']` |", '',
  '## Test Scenarios', '', '### 1. Cart', '', '#### 1.1 Add item', '', '**File:** `tests/test_cart.py`', '',
].join('\n');

describe('determinism profiles', () => {
  let root: string;
  const saved = { out: process.env.SELENIUM_MCP_OUTPUT_DIR, profile: process.env.SELENIUM_MCP_PROFILE, review: process.env.SELENIUM_MCP_PLAN_REVIEW };
  const useProfile = (name: string, overrides?: object) =>
    fs.writeFileSync(path.join(root, '.selenium-agent.json'), JSON.stringify({ profile: name, ...(overrides ? { overrides } : {}) }));
  const writePlan = (status = 'approved') => {
    fs.mkdirSync(path.join(root, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'specs', 'cart.md'), PLAN(status));
  };
  const write = (extra: Record<string, unknown> = {}) => new GeneratorWriteTestTool().execute(ctx, {
    testCode: TEST, filename: 'test_cart.py', outputDir: path.join(root, 'tests'), projectRoot: root, verify: false,
    framework: 'selenium-python-pytest', runCommand: { command: 'pytest', args: ['-q'] }, ...extra,
  });
  const testFile = () => path.join(root, 'tests', 'test_cart.py');

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-'));
    process.env.SELENIUM_MCP_OUTPUT_DIR = root;
    delete process.env.SELENIUM_MCP_PROFILE;
    delete process.env.SELENIUM_MCP_PLAN_REVIEW;
    resetProfileCache();
  });
  afterEach(() => {
    for (const [k, v] of [['SELENIUM_MCP_OUTPUT_DIR', saved.out], ['SELENIUM_MCP_PROFILE', saved.profile], ['SELENIUM_MCP_PLAN_REVIEW', saved.review]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    resetProfileCache();
  });

  describe('loading', () => {
    it('defaults to explore, which keeps today\'s behaviour', () => {
      const p = getProfile(root);
      expect(p.name).to.equal('explore');
      expect(p).to.include({ planApprovalRequired: false, allowRuleOverride: true, healPolicy: 'free', stabilityRuns: 0, audit: false });
    });
    it('reads .selenium-agent.json, with overrides, and the environment wins', () => {
      useProfile('strict', { stabilityRuns: 3 });
      expect(getProfile(root)).to.include({ name: 'strict', stabilityRuns: 3, healPolicy: 'locators-only' });
      expect(getProfile(root).overridden).to.deep.equal(['stabilityRuns']);
      process.env.SELENIUM_MCP_PROFILE = 'guided';
      expect(getProfile(root).name).to.equal('guided');
    });
    it('refuses unknown profiles and settings instead of falling back to explore', () => {
      expect(() => resolveProfile({ profile: 'strcit' })).to.throw(/Unknown profile "strcit"/);
      expect(() => resolveProfile({ profile: 'strict', overrides: { healPolicy: 'anything' as never } })).to.throw(/Invalid value/);
      expect(() => resolveProfile({ profile: 'strict', overrides: { sleeps: true } as never })).to.throw(/Unknown setting/);
      fs.writeFileSync(path.join(root, '.selenium-agent.json'), '{ broken');
      expect(() => getProfile(root)).to.throw(/not valid JSON/);
    });
    it('describes the rules in plain words', () => {
      const s = profileSummary(resolveProfile({ profile: 'strict' }));
      expect(s.rules.join(' ')).to.include('only change locators and waits').and.include('verify_test_stability');
    });
    it('agent_profile switches only with the user\'s words, and says what a looser profile turns off', async () => {
      writeProfile('strict', undefined, root);
      const refused = await new AgentProfileTool().execute(ctx, { set: 'explore' });
      expect(refused.isError).to.equal(true);
      const r = await new AgentProfileTool().execute(ctx, { set: 'explore', userRequest: 'switch to explore for this spike' });
      expect(r.content).to.include('Less strict than strict').and.include('locators are no longer locked');
      expect((await readAudit(root)).map(e => e.event)).to.deep.equal(['profile_changed']);
    });
  });

  describe('heal classifier', () => {
    const changed = (from: string, to: string) => summarize(classifyHeal(TEST, TEST.replace(from, to)));
    it('sees a locator change as a locator change', () => {
      expect(changed('By.ID, "add-3"', 'By.CSS_SELECTOR, "[data-testid=add-3]"')).to.deep.equal({ locator: 1 });
    });
    it('sees a changed expected value as an assertion change', () => {
      expect(changed('"1 items"', '"0 items"')).to.deep.equal({ assertion: 2 });
    });
    it('sees a removed click as a removed step', () => {
      expect(changed('    driver.find_element(By.ID, "add-3").click()\n', '')).to.deep.equal({ 'step-removed': 1 });
    });
    it('sees an extra wait and its import as allowed kinds', () => {
      const healed = TEST.replace('    assert', '    WebDriverWait(driver, 5).until(lambda d: d.find_element(By.ID, "x"))\n    assert')
        .replace('from selenium', 'import time\nfrom selenium');
      expect(summarize(classifyHeal(TEST, healed))).to.deep.equal({ wait: 1, import: 1 });
    });
    it('works for Java and Robot Framework', () => {
      const java = 'driver.findElement(By.id("login")).click();\nassertEquals("Welcome", driver.findElement(By.cssSelector("h1")).getText());';
      expect(summarize(classifyHeal(java, java.replace('By.id("login")', 'By.cssSelector("[data-test=login]")')))).to.deep.equal({ locator: 1 });
      expect(summarize(classifyHeal(java, java.replace('"Welcome"', '"Hello"')))).to.deep.equal({ assertion: 2 });
      const robot = '*** Test Cases ***\nLogin\n    Click Element    id=login\n    Page Should Contain    Welcome';
      expect(summarize(classifyHeal(robot, robot.replace('id=login', 'css:[data-testid="login"]')))).to.deep.equal({ locator: 1 });
      expect(summarize(classifyHeal(robot, robot.replace('Welcome', 'Hello')))).to.deep.equal({ assertion: 2 });
    });
    it('sees an expected value inside a wait as an assertion, not as a wait', () => {
      const t = [
        'def test_add_from_grid(shop):',
        '    shop.add_to_cart(2)',
        '    shop.wait_for_cart(1, "$89.99")',
        '    WebDriverWait(shop.driver, 10).until(EC.text_to_be_present_in_element((By.CSS_SELECTOR, \'[data-testid="cart-button"]\'), "1 items"))',
      ].join('\n');
      // The cart bug healed into a green test: the expected count and price change inside a wait helper.
      const healed = classifyHeal(t, t.replace('shop.wait_for_cart(1, "$89.99")', 'shop.wait_for_cart(0, "$0.00")'));
      expect(summarize(healed)).to.deep.equal({ assertion: 1 });
      expect(checkHealPolicy('locators-only', healed).ok).to.equal(false);
      expect(checkHealPolicy('assertions-need-approval', healed).ok).to.equal(false);
      expect(summarize(classifyHeal(t, t.replace('"1 items")', '"0 items")')))).to.deep.equal({ assertion: 1 });
      expect(summarize(classifyHeal(t, t.replace('    shop.wait_for_cart(1, "$89.99")\n', '')))).to.deep.equal({ assertion: 1 });
      // Timeouts and locators in a wait stay a wait.
      expect(summarize(classifyHeal(t, t.replace('WebDriverWait(shop.driver, 10)', 'WebDriverWait(shop.driver, 8)')))).to.deep.equal({ wait: 1 });
      expect(summarize(classifyHeal(t, t.replace('[data-testid="cart-button"]', '#cart')))).to.deep.equal({ wait: 1 });
    });
    it('sees a Selenium 3 to 4 API change as a locator change', () => {
      const py = 'driver.find_element_by_css_selector(\'[data-testid="x"]\').click()\nrows = driver.find_elements_by_class_name("row")';
      const py4 = 'driver.find_element(By.CSS_SELECTOR, \'[data-testid="x"]\').click()\nrows = driver.find_elements(By.CLASS_NAME, "row")';
      expect(summarize(classifyHeal(py, py4))).to.deep.equal({ locator: 2 });
      expect(summarize(classifyHeal('driver.findElementById("q").click();', 'driver.findElement(By.id("q")).click();'))).to.deep.equal({ locator: 1 });
      expect(summarize(classifyHeal('driver.FindElementById("q").Click();', 'driver.FindElement(By.Id("q")).Click();'))).to.deep.equal({ locator: 1 });
    });
    it('sees a locator change through a test-id helper as a locator change', () => {
      const t = 'def test_order(shop):\n    shop.click((By.ID, "placeOrderBtn"))\n    assert not shop.driver.find_elements(By.ID, "success")';
      const fixed = 'def test_order(shop):\n    shop.click(tid("place-order"))\n    assert not shop.driver.find_elements(*tid("payment-success"))';
      expect(summarize(classifyHeal(t, fixed))).to.deep.equal({ locator: 2 });
    });
    it('applies the policies', () => {
      const assertion = classifyHeal(TEST, TEST.replace('"1 items"', '"0 items"'));
      expect(checkHealPolicy('free', assertion).ok).to.equal(true);
      expect(checkHealPolicy('assertions-need-approval', assertion).ok).to.equal(false);
      expect(checkHealPolicy('assertions-need-approval', assertion, 'yes, the cart starts empty now').ok).to.equal(true);
      expect(checkHealPolicy('locators-only', assertion, 'yes').ok).to.equal(false);
      const other = classifyHeal(TEST, TEST.replace('def test_add_to_cart(driver):', 'def test_add_to_cart(driver, shop):'));
      expect(checkHealPolicy('locators-only', other).ok).to.equal(false);
      expect(checkHealPolicy('locators-only', other, 'ok').ok).to.equal(true);
    });
  });

  describe('locators and spec lock', () => {
    it('finds the locators of each language', () => {
      expect(extractLocators(TEST).map(l => l.value)).to.deep.equal(['add-3', "[data-testid='cart']"]);
      expect(extractLocators('driver.findElement(By.cssSelector("#q"));\nawait $(\'button=Go\')').map(l => l.value)).to.deep.equal(['#q', 'button=Go']);
      expect(extractLocators('    Click Element    id=login\n    Input Text    css:#q    x').map(l => l.value)).to.deep.equal(['login', '#q']);
    });
    it('allows the plan\'s elements in every spelling and refuses others', async () => {
      expect(planElementLocators(PLAN())).to.deep.equal(['#add-3', "[data-testid='cart']"]);
      const allowed = await loadAllowedLocators({ plan: PLAN(), dir: root });
      expect(unlockedLocators(TEST, allowed)).to.deep.equal([]);
      expect(unlockedLocators(TEST.replace('"add-3"', '"buy"'), allowed).map(l => l.value)).to.deep.equal(['buy']);
      fs.writeFileSync(path.join(root, 'locators.json'), JSON.stringify({ locators: [{ name: 'Buy', locator: 'id=buy' }] }));
      expect(unlockedLocators(TEST.replace('"add-3"', '"buy"'), await loadAllowedLocators({ plan: PLAN(), dir: root }))).to.deep.equal([]);
    });
    it('reads every locator in a cell the planner wrote, and placeholders such as <id>', async () => {
      const plan = [
        '# Shop', '', '## Elements', '', '| Element | Locator |', '|---|---|',
        '| Add to Cart in the grid (per product id) | `[data-testid="add-to-cart-<id>"]` |',
        '| Place Order / close checkout | `[data-testid="place-order"] / [data-testid="close-checkout"]` |',
        '| Payment method | `[data-testid="payment-credit-card"] / payment-paypal / payment-ideal` |',
        '| Billing fields | `[data-testid="billing-firstname"] … [data-testid="billing-country"]` |',
        '| Search / clear | `#q` / `#clear` |',
        '', '## Test Scenarios', '',
      ].join('\n');
      expect(planElementLocators(plan)).to.deep.equal([
        '[data-testid="add-to-cart-<id>"]',
        '[data-testid="place-order"]', '[data-testid="close-checkout"]',
        '[data-testid="payment-credit-card"]', '[data-testid="payment-paypal"]', '[data-testid="payment-ideal"]',
        '[data-testid="billing-firstname"]', '[data-testid="billing-country"]',
        '#q', '#clear',
      ]);
      const allowed = await loadAllowedLocators({ plan, dir: fs.mkdtempSync(path.join(root, 'cells-')) });
      const code = [
        'driver.find_element(By.CSS_SELECTOR, \'[data-testid="add-to-cart-2"]\').click()',
        'driver.find_element(By.CSS_SELECTOR, \'[data-testid="add-to-cart-10"]\').click()',
        'driver.find_element(By.CSS_SELECTOR, \'[data-testid="place-order"]\').click()',
        'driver.find_element(By.CSS_SELECTOR, \'[data-testid="payment-ideal"]\').click()',
        'driver.find_element(By.ID, "clear").click()',
      ].join('\n');
      expect(unlockedLocators(code, allowed)).to.deep.equal([]);
      // A placeholder stands for one name or number, not for any selector.
      const wider = 'driver.find_element(By.CSS_SELECTOR, \'[data-testid="add-to-cart-2"] ~ button\')';
      expect(unlockedLocators(wider, allowed).map(l => l.value)).to.deep.equal(['[data-testid="add-to-cart-2"] ~ button']);
      expect(unlockedLocators('driver.find_element(By.CSS_SELECTOR, \'[data-testid="billing-email"]\')', allowed)).to.have.length(1);
    });
    it('hashes a plan without its review status, so approving it does not change it', () => {
      expect(specHash(PLAN('draft'))).to.equal(specHash(PLAN('approved')));
      expect(specHash(PLAN())).not.to.equal(specHash(PLAN().replace('A shop.', 'A shop with coupons.')));
    });
  });

  describe('manifest lookup', () => {
    it('reads a manifest written on another machine relative to where it is now', () => {
      const m = {
        version: 1 as const, projectRoot: '/Users/alice/shop', baseUrl: '', framework: 'selenium-python-pytest', runCommand: null, configFile: null,
        tests: [{ file: '/Users/alice/shop/tests/cart/test_add.py', framework: 'selenium-python-pytest', createdAt: '' },
          { file: '/elsewhere/test_x.py', framework: 'selenium-python-pytest', createdAt: '' }],
        seedTests: [{ file: 'C:\\Users\\alice\\shop\\tests\\conftest.py', framework: 'selenium-python-pytest', description: '', createdAt: '' }],
        updatedAt: '',
      };
      const here = path.join(root, 'checkout');
      const r = rebaseManifest(m, here);
      expect(r.projectRoot).to.equal(here);
      expect(r.tests[0].file).to.equal(path.join(here, 'tests', 'cart', 'test_add.py'));
      expect(r.tests[1].file).to.equal('/elsewhere/test_x.py');
      const win = rebaseManifest({ ...m, projectRoot: 'C:\\Users\\alice\\shop' }, here);
      expect(win.seedTests![0].file).to.equal(path.join(here, 'tests', 'conftest.py'));
      expect(rebaseManifest(m, '/Users/alice/shop')).to.equal(m);
    });
    it('stops at the filesystem root when there is no manifest (C:\\ on Windows, / elsewhere)', async () => {
      expect(await findManifest(path.join(root, 'tests', 'test_cart.py'))).to.equal(null);
    });
  });

  describe('mutants', () => {
    it('changes an expected value a wait waits for, and never a separator or script', () => {
      const t = [
        'def test_add_from_grid(shop):',
        '    assert "Search Results (10 products)" in " ".join(heading.split())',
        '    shop.wait_for_cart(1, "$89.99")',
        '    WebDriverWait(shop.driver, 5).until(lambda d: d.execute_script("return arguments[0].validationMessage;", el))',
        '    WebDriverWait(shop.driver, 10).until(EC.visibility_of_element_located((By.ID, "x")))',
      ].join('\n');
      expect(assertionMutants(t, 'test_x.py', 10).map(m => m.after)).to.deep.equal([
        'assert "Search Results (10 products)__mutated__" in " ".join(heading.split())',
        'shop.wait_for_cart(1, "$89.99__mutated__")',
      ]);
    });
    it('changes the expected value, never the locator', () => {
      const [m] = assertionMutants(TEST, 'test_cart.py');
      expect(m.after).to.equal('assert cart.text == "1 items__mutated__"');
      expect(assertionMutants('assert d.find_element(By.ID, "q").text == "ok"', 'test.py')[0].after).to.include('By.ID, "q"').and.include('"ok__mutated__"');
      const testPath = path.join(root, 'tests', 'test_cart.py');
      expect(mutantPath(testPath, 1)).to.equal(path.join(root, 'tests', 'test_cart__mutant1.py'));
      expect(mutantsSupported('selenium-java-maven', 'CartTest.java').ok).to.equal(false);
    });
  });

  describe('generator_write_test', () => {
    it('explore: writes without a plan, as before', async () => {
      const r = await write();
      expect(r.isError).to.not.equal(true);
      expect(r.content).to.include('"profile": "explore"').and.not.include('verify_test_stability');
      expect(fs.existsSync(path.join(root, '.agent-audit.jsonl'))).to.equal(false);
    });
    it('guided: needs an approved plan; skipPlanReview and SELENIUM_MCP_PLAN_REVIEW=off do not apply', async () => {
      useProfile('guided');
      expect((await write()).content).to.include('give specFile');
      writePlan('draft');
      process.env.SELENIUM_MCP_PLAN_REVIEW = 'off';
      const draft = await write({ specFile: 'cart.md', skipPlanReview: true });
      expect(draft.isError).to.equal(true);
      expect(draft.content).to.include('requires an approved plan');
      writePlan('approved');
      const ok = await write({ specFile: 'cart.md' });
      expect(ok.isError).to.not.equal(true);
      expect(ok.content).to.include('call verify_test_stability');
      const entry = (await readManifest(root))!.tests[0];
      expect(entry.specHash).to.equal(specHash(PLAN()));
      expect(entry.codeHash).to.be.a('string');
      expect((await readAudit(root)).map(e => e.event)).to.deep.equal(['test_refused', 'test_refused', 'test_written']);
    });
    it('strict: no rule overrides, and no locators outside the locked set', async () => {
      useProfile('strict');
      writePlan();
      const sleepy = TEST.replace('    assert', '    import time; time.sleep(1)\n    assert');
      const r = await write({ specFile: 'cart.md', testCode: sleepy, allowRuleViolations: true });
      expect(r.content).to.include('allowRuleViolations does not apply');
      const guess = await write({ specFile: 'cart.md', testCode: TEST.replace('"add-3"', '"buy-button"') });
      expect(guess.content).to.include('locked locators').and.include('buy-button');
      expect((await write({ specFile: 'cart.md' })).isError).to.not.equal(true);
    });
  });

  describe('healer_fix_test', () => {
    const fix = (fixedCode: string, extra: Record<string, unknown> = {}) =>
      new HealerFixTestTool().execute(ctx, { testPath: testFile(), fixedCode, fixDescription: 'heal', framework: 'selenium-python-pytest', ...extra });

    it('guided: an assertion change needs the user\'s approval, which goes into the audit log', async () => {
      useProfile('guided');
      writePlan();
      await write({ specFile: 'cart.md' });
      const changed = TEST.replace('"1 items"', '"0 items"');
      const refused = await fix(changed);
      expect(refused.isError).to.equal(true);
      expect(refused.content).to.include('needs the user\'s approval').and.include('"0 items"');
      expect(fs.readFileSync(testFile(), 'utf-8')).to.equal(TEST);
      const ok = await fix(changed, { userApproval: 'yes, an empty cart is right now' });
      expect(ok.isError).to.not.equal(true);
      const events = await readAudit(root);
      expect(events.at(-1)).to.include({ event: 'heal_applied', userApproval: 'yes, an empty cart is right now' });
    });
    it('an edit made with another tool cannot be laundered through the healer', async () => {
      useProfile('guided');
      writePlan();
      await write({ specFile: 'cart.md' });
      const edited = TEST.replace('"1 items"', '"0 items"');
      fs.writeFileSync(testFile(), edited);
      const r = await fix(edited);
      expect(r.isError).to.equal(true);
      expect(r.content).to.include('changed since the generator or healer last wrote it');
      expect((await fix(edited, { userApproval: 'yes, I changed it myself' })).isError).to.not.equal(true);
    });
    it('strict: locators may change, assertions never, and not against a changed plan', async () => {
      useProfile('strict');
      writePlan();
      await write({ specFile: 'cart.md' });
      expect((await fix(TEST.replace('"1 items"', '"0 items"'), { userApproval: 'yes' })).content).to.include('only locators and waits');
      fs.writeFileSync(path.join(root, 'locators.json'), JSON.stringify(['#buy-3']));
      const healed = await fix(TEST.replace('"add-3"', '"buy-3"'));
      expect(healed.isError).to.not.equal(true);
      expect(healed.content).to.include('"locator": 1');
      fs.writeFileSync(path.join(root, 'specs', 'cart.md'), PLAN().replace('A shop.', 'A shop with coupons.'));
      expect((await fix(TEST)).content).to.include('changed since this test was written');
    });
  });

  describe('verify_test_stability and the CI gate', () => {
    const runner = (opts: { flakyOn?: number; mutantsGreen?: boolean } = {}): Runner => {
      let runs = 0;
      return async (_cmd, args) => {
        const mutant = args.some(a => a.includes('__mutant'));
        if (mutant) return { exitCode: opts.mutantsGreen ? 0 : 1, stdout: '', stderr: '' };
        runs++;
        return { exitCode: runs === opts.flakyOn ? 1 : 0, stdout: '', stderr: '' };
      };
    };
    const verify = (r: Runner) => new VerifyTestStabilityTool(r).execute(ctx, { testPath: testFile() });

    it('verifies a stable test that fails for the right reason, and the gate passes', async () => {
      useProfile('guided');
      writePlan();
      await write({ specFile: 'cart.md' });
      expect((await runGate(root)).level).to.equal('fail');
      const r = await verify(runner());
      expect(JSON.parse(r.content)).to.include({ passed: true });
      expect((await readManifest(root))!.tests[0].verification).to.include({ passed: true, runs: 3, greenRuns: 3 });
      expect(fs.readdirSync(path.join(root, 'tests'))).to.deep.equal(['test_cart.py']);
      const gate = await runGate(root);
      expect(gate.level, JSON.stringify(gate)).to.equal('ok');
    });
    it('rejects a flaky test and one whose assertions check nothing', async () => {
      useProfile('guided');
      writePlan();
      await write({ specFile: 'cart.md' });
      const flaky = JSON.parse((await verify(runner({ flakyOn: 2 }))).content);
      expect(flaky.passed).to.equal(false);
      expect(flaky.reasons[0]).to.include('flaky: red on run 2');
      const weak = JSON.parse((await verify(runner({ mutantsGreen: true }))).content);
      expect(weak.passed).to.equal(false);
      expect(weak.reasons[0]).to.include('stayed green');
    });
    it('a heal, or an edit outside the agent, makes a verified test unverified again', async () => {
      useProfile('strict');
      writePlan();
      await write({ specFile: 'cart.md' });
      await verify(runner());
      expect((await runGate(root)).level).to.equal('ok');
      fs.writeFileSync(testFile(), TEST.replace('"1 items"', '"2 items"'));
      const gate = await runGate(root);
      expect(gate.level).to.equal('fail');
      expect(gate.tests[0].checks.find(c => c.check === 'content')!.detail).to.include('changed outside the agent');
      expect(gate.tests[0].checks.find(c => c.check === 'verified')!.level).to.equal('fail');
    });
    it('the gate fails on a plan changed since the test was written (strict)', async () => {
      useProfile('strict');
      writePlan();
      await write({ specFile: 'cart.md' });
      await verify(runner());
      fs.writeFileSync(path.join(root, 'specs', 'cart.md'), PLAN().replace('A shop.', 'A shop with coupons.'));
      const gate = await runGate(root);
      expect(gate.tests[0].checks.find(c => c.check === 'spec lock')!.level).to.equal('fail');
    });
  });
});
