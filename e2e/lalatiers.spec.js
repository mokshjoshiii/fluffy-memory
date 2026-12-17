/* LalaTiers — Playwright end-to-end spec (three-page layout).
   Requires the dev dependency:  npm i -D @playwright/test && npx playwright install chromium
   Run against a seeded dev server:  SEED_DEV=1 npm start &  →  npx playwright test e2e/

   Page layout since v5.1:  /  = public site ·  /admin  = admin panel ·
   /tester  = tester workspace. Mirror these checks when you change UI structure. */
import { test, expect } from '@playwright/test';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';

test.describe('LalaTiers platform', () => {
  test('homepage renders leaderboard with working icons', async ({ page }) => {
    await page.goto(BASE + '/');
    await page.waitForSelector('.lb-row', { timeout: 8000 });
    expect(await page.locator('.lb-row').count()).toBeGreaterThanOrEqual(10);
    const broken = await page.evaluate(() =>
      [...document.images].filter(i => (i.src.includes('/icons/') || i.src.includes('/api/v1/avatar')) && i.complete && i.naturalWidth === 0 && !i.dataset.fb).length);
    expect(broken).toBe(0);
  });

  test('exactly one Staff entry point for anonymous users', async ({ page }) => {
    await page.goto(BASE + '/');
    await page.waitForSelector('.lb-row');
    expect(await page.locator("#nav-auth .nav-btn:has-text('Staff')").count()).toBe(1);
    // the staff entry point links to the dedicated admin page
    expect(await page.locator('#nav-auth a.nav-btn[href="/admin"]').count()).toBe(1);
  });

  test('all three direct page URLs work and refresh correctly', async ({ page }) => {
    await page.goto(BASE + '/admin');
    await page.waitForSelector('h1');
    await expect(page.locator('h1')).toContainText(/Admin Login|Overview|Owner setup/);
    await page.reload();
    await page.waitForSelector('h1');
    await expect(page.locator('h1')).toContainText(/Admin Login|Overview|Owner setup/);
    await page.goto(BASE + '/tester');
    await page.waitForSelector('h1');
    await expect(page.locator('h1')).toContainText(/Tester Login|Submit test/);
    await page.goto(BASE + '/admin.html');
    await page.waitForSelector('h1');
    await expect(page.locator('h1')).toContainText(/Admin Login|Overview|Owner setup/);
  });

  test('search keeps focus and never recreates the input', async ({ page }) => {
    await page.goto(BASE + '/');
    await page.waitForSelector('#nav-search');
    await page.evaluate("document.getElementById('nav-search').__marker = 42");
    await page.click('#nav-search');
    await page.keyboard.type('vex', { delay: 60 });
    await page.waitForSelector('#search-pop .sp-item', { timeout: 4000 });
    expect(await page.evaluate("document.activeElement && document.activeElement.id === 'nav-search'")).toBe(true);
    expect(await page.evaluate("document.getElementById('nav-search').__marker")).toBe(42);
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/#player\//);
  });

  test('gamemode tabs filter the leaderboard (meta.gamemodes is populated)', async ({ page }) => {
    await page.goto(BASE + '/');
    await page.waitForSelector('.lb-row');
    expect(await page.locator('.gm-tab').count()).toBeGreaterThanOrEqual(10);
    await page.locator('.gm-tab', { hasText: 'Sword' }).click();
    await page.waitForURL(/rankings\/sword/);
    await expect(page.locator('.lb-row').first()).toBeVisible();
  });

  test('admin login reaches the panel; tester is denied admin (RBAC)', async ({ page }) => {
    await page.goto(BASE + '/tester');
    await page.fill("input[name='username']", 'tester');
    await page.fill("input[name='password']", 'Tester#Demo1234');
    await page.click("form[data-submit='tx_login'] button");
    await page.waitForSelector('.adm-nav');
    await expect(page.locator('.adm-hero h1')).toContainText('Submit test');
    // tester opens /admin → denied view (server enforces the real gate on every API call)
    await page.goto(BASE + '/admin');
    await page.waitForSelector('h4');
    await expect(page.locator("h4:has-text('No admin access')")).toBeVisible();
  });

  test('admin panel tabs render data (players table + audit log)', async ({ page }) => {
    await page.goto(BASE + '/admin');
    await page.fill("input[name='username']", 'admin');
    await page.fill("input[name='password']", 'Admin#Demo1234');
    await page.click("form[data-submit='adm_login'] button");
    await page.waitForSelector('.adm-nav');
    await page.locator('.adm-nav', { hasText: 'Players' }).click();
    await page.waitForSelector('#players-table tbody tr');
    expect(await page.locator('#players-table tbody tr').count()).toBeGreaterThanOrEqual(1);
    await page.locator('.adm-nav', { hasText: 'Audit Log' }).click();
    await page.waitForSelector('#audit-table tbody tr');
  });

  test('mobile 375px: no horizontal overflow, drawer search works', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(BASE + '/');
    await page.waitForSelector('.lb-row');
    expect(await page.evaluate('document.documentElement.scrollWidth - window.innerWidth')).toBeLessThanOrEqual(1);
    await page.click("[data-action='drawer_toggle']");
    await expect(page.locator('#drawer.open')).toBeVisible();
    await page.click('#drawer-search');
    await page.keyboard.type('vex', { delay: 50 });
    await page.waitForSelector('#drawer-search-pop .sp-item', { timeout: 4000 });
    expect(await page.evaluate("document.activeElement && document.activeElement.id === 'drawer-search'")).toBe(true);
  });

  test('no JavaScript errors across the session', async ({ page }) => {
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
    await page.goto(BASE + '/');
    await page.waitForSelector('.lb-row');
    await page.goto(BASE + '/#methodology');
    await page.waitForTimeout(600);
    await page.goto(BASE + '/#rules');
    await page.waitForTimeout(400);
    await page.goto(BASE + '/admin');
    await page.waitForTimeout(600);
    await page.goto(BASE + '/tester');
    await page.waitForTimeout(600);
    expect(errors).toEqual([]);
  });
});
