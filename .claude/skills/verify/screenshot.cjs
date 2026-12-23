// Sign in to the running dev server and screenshot every page.
// Exits 1 on a page error, a failed load or a redirect back to /login.
const { chromium } = require('playwright');

(async () => {
  const [base = 'http://localhost:3100', out = '/tmp'] = process.argv.slice(2);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const problems = [];
  page.on('pageerror', (e) => problems.push(`${page.url()}: ${e.message}`));

  await page.goto(`${base}/login`, { waitUntil: 'networkidle' });
  await page.fill('input[type=email]', 'verify@example.invalid');
  await page.fill('input[type=password]', 'anything');
  await page.click('button[type=submit]');
  await page.waitForURL(`${base}/`);

  for (const path of ['/', '/ledger', '/simulator']) {
    const response = await page.goto(base + path, { waitUntil: 'networkidle' });
    const file = `${out}/verify-${path.slice(1) || 'dashboard'}.png`;
    await page.screenshot({ path: file, fullPage: true });
    const alerts = (await page.locator('[role=alert]').allInnerTexts()).filter(Boolean);
    console.log(path, response.status(), file, alerts.length ? alerts : '');
    if (!response.ok() || page.url().includes('/login')) problems.push(`${path} did not load`);
  }

  await browser.close();
  problems.forEach((p) => console.error(p));
  process.exit(problems.length ? 1 : 0);
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
