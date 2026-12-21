import { chromium } from 'playwright';
const exe = process.env.CHROME_PATH; // optional: a local Chrome; empty = Playwright's own
const browser = await chromium.launch({ executablePath: exe, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 950 } });
const logs = [];
page.on('pageerror', (e) => logs.push('pageerror: ' + e.message + '\n' + (e.stack||'').split('\n').slice(0,4).join('\n')));
page.on('console', (m) => logs.push(m.type() + ': ' + m.text().slice(0, 1500)));
await page.goto('http://localhost:5173/?port=8765&token=dev');
await page.waitForTimeout(8000);
await page.screenshot({ path: '/tmp/ui_dbg.png' });
console.log(logs.slice(0, 30).join('\n'));
console.log((await page.content()).slice(0, 1500));
await browser.close();
