// End-to-end: the real page + the real memcard core, running in the PC simulator
// (tests/sim.c) against a throwaway fake console.
// Build first: make build/sim build/ui.html build/three.module.min.js.gz
const { test, expect } = require('@playwright/test');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SHOTS = process.env.MC_SHOTS;
let sim, root, base, port = 18200 + 100 * +(process.env.TEST_PARALLEL_INDEX || 0); // each worker has its own ports

async function startSim(args = []) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'memcard-e2e-'));
  fs.rmdirSync(root);
  port++;
  base = `http://127.0.0.1:${port}`;
  sim = spawn(path.join(ROOT, 'build/sim'), ['--port', String(port), '--ui', path.join(ROOT, 'build/ui.html'),
    '--three', path.join(ROOT, 'build/three.module.min.js.gz'), '--root', root, ...args],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    sim.stdout.on('data', d => String(d).includes('simulator:') && resolve());
    sim.on('exit', code => reject(new Error('sim exited ' + code)));
  });
}
const api = async (p, opt) => (await fetch(base + p, opt)).json();
const post = (p, body) => api(p, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) });
const fast = () => post('/api/mc/settings', { poll_seconds: 2, settle_seconds: 1 });
const home = (...p) => path.join(root, 'home', ...p);
const card = (...p) => path.join(root, 'usb0', 'memcard', ...p);
const cardOn = (n, ...p) => path.join(root, 'usb' + n, 'memcard', ...p);
const cardsInUse = async n => expect.poll(async () => (await api('/api/mc/status')).card.count, { timeout: 30000 }).toBe(n);
const synced = async n => expect.poll(async () => (await api('/api/mc/status')).watcher.synced, { timeout: 30000 }).toBe(n);
const game = (page, name) => page.locator('.game', { hasText: name });
const toCard = page => page.click('#sideCard');
const toConsole = page => page.click('#sideConsole');
const states = (page, state) => page.locator(`#list .state[data-state="${state}"]`);
const pickProfile = (page, name) => page.locator('#dUsers label', { hasText: name }).click();
const cdUp = page => page.locator('#cd').waitFor({ state: 'visible' });
const cdGone = page => page.locator('#cd').waitFor({ state: 'hidden', timeout: 30000 });
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name) }); };

test.afterEach(async () => {
  if (sim) sim.kill();
  if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
});

test('a save of a game that is not installed shows the name kept on the card', async ({ page }) => {
  await startSim(['--no-usb']);
  fs.mkdirSync(card(), { recursive: true });
  fs.writeFileSync(card('titles.tsv'), '#ps5-memcard-titles v1\ttitle_name\nPPSA21564\tASTRO BOT\n');
  for (const id of ['PPSA21564', 'PPSA99999']) {
    fs.mkdirSync(card('10000000', id), { recursive: true });
    fs.writeFileSync(card('10000000', id, 'sdimg_SAVE'), '\x02save');
  }
  await post('/sim/usb?on=1');
  await synced(7);
  expect(fs.readFileSync(card('titles.tsv'), 'utf8')).toContain('PPSA02530\tReturnal\n'); // backed up just now
  await page.goto(base);
  await toCard(page);
  await expect(game(page, 'ASTRO BOT')).toHaveCount(1);
  await expect(game(page, 'PPSA21564')).toHaveCount(0); // the name instead of the id
  await expect(game(page, 'PPSA99999')).toHaveCount(1); // not in the table: the id
});

test('each side lists its saves, by game and then by user', async ({ page }) => {
  await startSim();
  await synced(7);
  await page.goto(base);
  await expect(page.locator('#sideConsole')).toHaveAttribute('aria-pressed', 'true'); // the console first
  await expect(page.locator('#nConsole')).toHaveText('7');
  await expect(page.locator('#nCard')).toHaveText('7');
  await expect(page.locator('#chipName')).toHaveText('USB 0');
  await expect(page.locator('#chipText')).toHaveText('Every save is copied');
  await expect(page.locator('.game')).toHaveCount(5);
  await expect(page.locator('.sv')).toHaveCount(7);
  await expect(states(page, 'synced')).toHaveCount(7);
  await expect(page.locator('#list').getByText('Import', { exact: true })).toHaveCount(0);
  await expect(game(page, "Astro's Playroom").locator('.us h3')).toHaveText(['heyde', 'player-two']);
  await shot(page, 'console-desktop.png');

  await toCard(page);
  await expect(page.locator('#backupAll')).toBeHidden();
  await expect(page.locator('#list').getByText('Back up', { exact: true })).toHaveCount(0);
  await expect(page.locator('.game')).toHaveCount(5);
  const got = game(page, 'Ghost of Tsushima');
  await expect(got.locator('.sv')).toHaveCount(2); // the sce_bu system copy is not mirrored
  await expect(got.locator('.us h3')).toHaveText(['heyde']); // two saves, one user, one heading
  await expect(got).toContainText('Autosave');
  await expect(game(page, 'Stellar Blade').locator('.us h3')).toHaveText('player-two');
  await expect(game(page, 'God of War')).toContainText('PS4');
  // bytes on the card are the bytes on the console
  expect(fs.readFileSync(card('10000000/PPSA02530/sdimg_RETURNAL0000')).equals(
    fs.readFileSync(home('10000000/savedata_prospero/PPSA02530/sdimg_RETURNAL0000')))).toBe(true);
  expect(fs.existsSync(card('10000000/CUSA07408/GOWSAVE0000.bin'))).toBe(true);
  await shot(page, 'card-desktop.png');

  await page.fill('#q', 'stellar');
  await expect(page.locator('.game')).toHaveCount(1);
  await page.fill('#q', 'nothing like it');
  await expect(page.locator('#empty')).toContainText('Nothing on the card matches');
  await page.fill('#q', '');
  await page.reload(); // the side is remembered
  await expect(page.locator('#sideCard')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.game')).toHaveCount(5);
});

test('a save that is on one side only is found from the other side', async ({ page }) => {
  await startSim();
  await synced(7);
  fs.rmSync(home('1b2c3d4e/savedata_prospero/PPSA08338'), { recursive: true });
  await expect.poll(async () => (await api('/api/mc/console')).saves.length, { timeout: 30000 }).toBe(6);
  await page.goto(base);
  await expect(page.locator('.sv')).toHaveCount(6);
  await expect(game(page, 'Stellar Blade')).toHaveCount(0);
  await page.fill('#q', 'stellar');
  await expect(page.locator('#empty')).toContainText('1 match on the card.');
  await toCard(page);
  await expect(states(page, 'card_only')).toHaveText('Not on the console');
});

test('a save that changes is picked up and copied without being asked', async ({ page }) => {
  await startSim();
  await fast();
  await synced(7);
  await page.goto(base);
  await expect(states(page, 'synced')).toHaveCount(7);
  const save = home('10000000/savedata_prospero/PPSA02530/sdimg_RETURNAL0000');
  fs.writeFileSync(save, Buffer.concat([Buffer.from([2]), Buffer.from('a brand new run of the game')]));
  await expect.poll(() => fs.readFileSync(card('10000000/PPSA02530/sdimg_RETURNAL0000')).toString('latin1'), { timeout: 30000 })
    .toContain('a brand new run');
  expect(fs.existsSync(card('10000000/PPSA02530/sdimg_RETURNAL0000.prev'))).toBe(true);
  await expect(game(page, 'Returnal').locator('.sv')).toContainText('Today');
  await expect(states(page, 'synced')).toHaveCount(7);
});

test('the switch in the top bar turns automatic backup off and on', async ({ page }) => {
  await startSim();
  await fast();
  await synced(7);
  await page.goto(base);
  const btn = page.locator('#auto');
  await expect(btn).toHaveAttribute('aria-checked', 'true');
  await btn.click();
  await expect(btn).toHaveAttribute('aria-checked', 'false');
  const cfg = () => JSON.parse(fs.readFileSync(path.join(root, 'data/config.json'), 'utf8'));
  expect(cfg().enabled).toBe(false);
  expect(cfg().settle_seconds).toBe(1); // other settings are left as they were
  await page.click('#gear');
  await expect(page.locator('#cEnabled')).not.toBeChecked();
  await page.keyboard.press('Escape');

  // A changed save stays on the console while it is off.
  const save = home('1b2c3d4e/savedata_prospero/PPSA08338/sdimg_STELLAR0000');
  fs.writeFileSync(save, Buffer.concat([Buffer.from([3]), Buffer.from('not mirrored')]));
  await page.waitForTimeout(5000);
  const st = await api('/api/mc/status');
  expect(st.watcher.waiting).toBeGreaterThan(0);
  await expect(page.locator('#chipText')).toHaveText('1 save to copy');
  await shot(page, 'auto-off.png');

  await btn.click();
  await expect(btn).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('#cEnabled')).toBeChecked();
  expect(cfg().enabled).toBe(true);
  await synced(7);
});

test('manual backup works with automatic backup switched off', async ({ page }) => {
  await startSim();
  await fast();
  await synced(7);
  await page.goto(base);
  await page.click('#gear');
  await page.uncheck('#cEnabled');
  await page.click('#saveSet');
  await expect(page.locator('#setD')).toBeHidden();
  await expect(page.locator('#auto')).toHaveAttribute('aria-checked', 'false');
  expect(JSON.parse(fs.readFileSync(path.join(root, 'data/config.json'), 'utf8')).enabled).toBe(false);

  const save = home('1b2c3d4e/savedata_prospero/PPSA08338/sdimg_STELLAR0000');
  fs.writeFileSync(save, Buffer.concat([Buffer.from([2]), Buffer.from('manual only')]));
  const row = game(page, 'Stellar Blade').locator('.sv');
  await expect(row.locator('.state')).toHaveText('Waiting to copy', { timeout: 30000 });
  await page.waitForTimeout(5000); // several watcher passes: still not copied
  expect(fs.readFileSync(card('1b2c3d4e/PPSA08338/sdimg_STELLAR0000')).toString('latin1')).not.toContain('manual only');
  await row.getByRole('button', { name: 'Back up' }).click();
  await expect.poll(() => fs.readFileSync(card('1b2c3d4e/PPSA08338/sdimg_STELLAR0000')).toString('latin1'), { timeout: 30000 })
    .toContain('manual only');
  await expect(row.locator('.state')).toHaveText('On the card', { timeout: 30000 });
});

test('a card save is imported into the profile that was picked', async ({ page }) => {
  await startSim();
  await synced(7);
  await page.goto(base);
  const target = home('10000000/savedata_prospero/PPSA08338/sdimg_STELLAR0000');
  expect(fs.existsSync(target)).toBe(false);
  await toCard(page);
  await game(page, 'Stellar Blade').getByRole('button', { name: 'Import' }).click();
  await expect(page.locator('#imp')).toBeVisible();
  await expect(page.locator('#dTitle')).toContainText('Stellar Blade');
  await expect(page.locator('#dGo')).toBeDisabled(); // two profiles: one has to be chosen
  await expect(page.locator('#dUsers label')).toHaveCount(2);
  await expect(page.locator('#dPrevBox')).toBeHidden(); // nothing older to go back to
  await shot(page, 'import-dialog.png');
  await pickProfile(page, 'heyde');
  await expect(page.locator('#dWarn')).toBeHidden();
  await page.click('#dGo');
  await expect(page.locator('#imp')).toBeHidden({ timeout: 15000 });
  await expect(page.locator('#msg')).toHaveText('Imported Stellar Blade to heyde');
  expect(fs.readFileSync(target).equals(fs.readFileSync(card('1b2c3d4e/PPSA08338/sdimg_STELLAR0000')))).toBe(true);
  expect(fs.existsSync(path.join(root, 'data/import'))).toBe(false); // staging is cleaned up
  // the imported save now belongs to heyde on the console, and gets mirrored for heyde too
  await toConsole(page);
  await expect(game(page, 'Stellar Blade').locator('.us h3')).toHaveText(['heyde', 'player-two']);
});

test('importing over an existing save asks first, and the previous copy can be restored', async ({ page }) => {
  await startSim();
  await fast();
  await synced(7);
  const save = home('10000000/savedata_prospero/PPSA01325/sdimg_ASTRO0000');
  const original = fs.readFileSync(save);
  fs.writeFileSync(save, Buffer.concat([Buffer.from([2]), Buffer.from('progress I regret')]));
  await expect.poll(() => fs.existsSync(card('10000000/PPSA01325/sdimg_ASTRO0000.prev')), { timeout: 30000 }).toBe(true);
  await page.goto(base);
  await toCard(page);
  await game(page, "Astro's Playroom").locator('.us', { hasText: 'heyde' }).getByRole('button', { name: 'Import' }).click();
  await pickProfile(page, 'heyde');
  await expect(page.locator('#dWarn')).toContainText('already has this save');
  await expect(page.locator('#dGo')).toHaveText('Replace and import');
  await page.check('#dPrev');
  await page.click('#dGo');
  await expect(page.locator('#imp')).toBeHidden({ timeout: 15000 });
  expect(fs.readFileSync(save).equals(original)).toBe(true);
});

test('auto backup is on from the start, pauses during an import and goes back on', async ({ page }) => {
  await startSim(['--import-ms', '6000']);
  expect(fs.existsSync(path.join(root, 'data/config.json'))).toBe(false); // nothing configured yet
  expect((await api('/api/mc/settings')).settings.enabled).toBe(true);
  await fast();
  await synced(7);
  await page.goto(base);
  await toCard(page);
  await game(page, 'Stellar Blade').getByRole('button', { name: 'Import' }).click();
  await pickProfile(page, 'heyde');
  await expect(page.locator('#dAuto')).toBeVisible();
  await shot(page, 'import-pause-dialog.png');
  await page.click('#dGo');
  await expect(page.locator('#cdT')).toHaveText('Importing Stellar Blade');
  await shot(page, 'import-paused.png');
  // a save that changes meanwhile waits for the import to end
  const rel = '10000000/PPSA02530/sdimg_RETURNAL0000';
  fs.writeFileSync(home('10000000/savedata_prospero/PPSA02530/sdimg_RETURNAL0000'), '\x02changed during the import');
  await page.waitForTimeout(3500);
  expect((await api('/api/mc/status')).watcher.paused).toBe(true);
  expect(fs.readFileSync(card(rel)).toString('latin1')).not.toContain('changed during');
  await expect(page.locator('#imp')).toBeHidden({ timeout: 15000 });
  const w = (await api('/api/mc/status')).watcher;
  expect([w.enabled, w.paused]).toEqual([true, false]);
  await expect(page.locator('#auto')).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => fs.readFileSync(card(rel)).toString('latin1'), { timeout: 30000 }).toContain('changed during');
});

test('an import that is refused does not leave auto backup paused, and off stays off', async () => {
  await startSim();
  await synced(7);
  const id = encodeURIComponent('1b2c3d4e/PPSA08338/sdimg_STELLAR0000');
  await post('/sim/running?title=PPSA08338');
  expect((await post(`/api/mc/import?id=${id}&uid=10000000`)).error).toContain('running');
  expect((await post(`/api/mc/import?id=${id}&uid=nobody`)).error).toBeTruthy();
  await expect.poll(async () => (await api('/api/mc/status')).watcher.paused).toBe(false);
  await post('/sim/running?title=');
  await post('/api/mc/settings', { enabled: false });
  expect((await post(`/api/mc/import?id=${id}&uid=10000000`)).ok).toBe(true);
  expect((await api('/api/mc/status')).watcher.enabled).toBe(false);
});

test('importing the save of a running game is refused', async ({ page }) => {
  await startSim();
  await synced(7);
  await post('/sim/running?title=PPSA08338');
  await page.goto(base);
  await toCard(page);
  await game(page, 'Stellar Blade').getByRole('button', { name: 'Import' }).click();
  await pickProfile(page, 'heyde');
  await page.click('#dGo');
  await expect(page.locator('#dErr')).toContainText('That game is running');
  await expect(page.locator('#cd')).toBeHidden();
  await expect(page.locator('#dGo')).toBeEnabled(); // the dialog is still there, with the choice made
  expect(fs.existsSync(home('10000000/savedata_prospero/PPSA08338/sdimg_STELLAR0000'))).toBe(false);
});

test('deleting from the card needs a second click', async ({ page }) => {
  await startSim();
  await synced(7);
  await post('/api/mc/settings', { enabled: false });
  await page.goto(base);
  await toCard(page);
  const del = game(page, 'Returnal').locator('.del');
  await del.click();
  await expect(del).toHaveText('Delete?');
  expect(fs.existsSync(card('10000000/PPSA02530/sdimg_RETURNAL0000'))).toBe(true);
  await del.click();
  await expect(game(page, 'Returnal')).toHaveCount(0);
  expect(fs.existsSync(card('10000000/PPSA02530'))).toBe(false);
  expect(fs.existsSync(home('10000000/savedata_prospero/PPSA02530/sdimg_RETURNAL0000'))).toBe(true);
  await toConsole(page);
  await expect(game(page, 'Returnal').locator('.state')).toHaveText('Not on the card');
});

test('while something is copied a CD spins and nothing can be pressed', async ({ page }) => {
  await startSim(['--import-ms', '4000']);
  await synced(7);
  await page.goto(base);
  // a backup asked for on the page
  await game(page, 'Returnal').getByRole('button', { name: 'Back up' }).click();
  await cdUp(page);
  await cdGone(page);
  await expect(game(page, 'Returnal').getByRole('button', { name: 'Back up' })).toBeFocused(); // back where it was

  // an import: the page stays shut until it is over
  await toCard(page);
  await game(page, 'Stellar Blade').getByRole('button', { name: 'Import' }).click();
  await pickProfile(page, 'heyde');
  await page.click('#dGo');
  await cdUp(page);
  await expect(page.locator('#cdT')).toHaveText('Importing Stellar Blade');
  expect(await page.evaluate(() => getComputedStyle(document.querySelector('.disc')).animationName)).toBe('cd');
  await shot(page, 'cd.png');
  for (const id of ['#auto', '#gear', '#dCancel', '#sideConsole']) {
    const b = await page.locator(id).boundingBox();
    await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  }
  for (const k of ['Escape', 'Escape', 'Tab', 'Enter', 'Space']) await page.keyboard.press(k);
  await expect(page.locator('#cd')).toBeVisible();
  await expect(page.locator('#imp')).toBeVisible(); // still open underneath
  await expect(page.locator('#setD')).toBeHidden();
  await expect(page.locator('#auto')).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('#sideCard')).toHaveAttribute('aria-pressed', 'true');
  await cdGone(page);
  await expect(page.locator('#imp')).toBeHidden();
  await page.click('#gear'); // and everything works again
  await expect(page.locator('#setD')).toBeVisible();
});

test('a dialog that is open when a copy starts by itself is still there afterwards', async ({ page }) => {
  await startSim(['--import-ms', '3000']);
  await synced(7);
  await page.goto(base);
  await toCard(page);
  await game(page, 'Stellar Blade').getByRole('button', { name: 'Import' }).click();
  await pickProfile(page, 'heyde');
  const id = encodeURIComponent('10000000/PPSA02530/sdimg_RETURNAL0000');
  const other = post(`/api/mc/import?id=${id}&uid=1b2c3d4e`); // from somewhere else
  await cdUp(page);
  await expect(page.locator('#cdT')).toHaveText('Importing a save');
  await other;
  await cdGone(page);
  await expect(page.locator('#imp')).toBeVisible();
  await expect(page.locator('#dUsers label', { hasText: 'heyde' }).locator('input')).toBeChecked();
  await expect(page.locator('#dGo')).toBeEnabled();
});

test('the page is not left shut when the console goes away', async ({ page }) => {
  await startSim(['--import-ms', '60000']);
  await synced(7);
  await page.goto(base);
  await cdGone(page);
  post('/api/mc/import?id=' + encodeURIComponent('10000000/PPSA02530/sdimg_RETURNAL0000') + '&uid=1b2c3d4e').catch(() => {});
  await cdUp(page);
  sim.kill();
  await cdGone(page);
  await expect(page.locator('#chipText')).toHaveText('Lost contact with the console');
});

test('without a drive the console is still listed, nothing is written, and plugging one in starts the mirror', async ({ page }) => {
  await startSim(['--no-usb']);
  await page.goto(base);
  await expect(page.locator('#chipName')).toHaveText('No card');
  await expect(page.locator('#chipText')).toHaveText('Plug in a USB drive');
  await expect(page.locator('.sv')).toHaveCount(7);
  await expect(states(page, 'no_card')).toHaveCount(7);
  await expect(page.locator('#backupAll')).toBeDisabled();
  await expect(game(page, 'Returnal').getByRole('button', { name: 'Back up' })).toBeDisabled();
  await toCard(page);
  await expect(page.locator('#empty')).toContainText('No memory card');
  expect(fs.existsSync(path.join(root, 'usb0', 'memcard'))).toBe(false);
  await shot(page, 'no-drive.png');
  await post('/sim/usb?n=0&on=1');
  await expect(page.locator('#chipName')).toHaveText('USB 0', { timeout: 15000 });
  await synced(7);
  await expect(page.locator('.game')).toHaveCount(5, { timeout: 30000 });
});

test('names from the console are shown as text, never as markup', async ({ page }) => {
  await startSim(['--no-usb']);
  fs.writeFileSync(home('1b2c3d4e/username.dat'), '<img src=x>');
  await post('/sim/usb?n=0&on=1');
  await synced(7);
  await page.goto(base);
  await expect(game(page, 'Stellar Blade').locator('.us h3')).toHaveText('<img src=x>');
  await toCard(page);
  await game(page, 'Stellar Blade').getByRole('button', { name: 'Import' }).click();
  await expect(page.locator('#dMeta')).toContainText('by <img src=x>');
  expect(await page.locator('img[src="x"]').count()).toBe(0);
});

test('a second drive is left alone until it is made a card, then gets every save', async ({ page }) => {
  await startSim();
  await synced(7);
  await page.goto(base);
  await cdGone(page);
  await page.click('#chip');
  await expect(page.locator('.drv')).toHaveCount(1); // one drive, one card
  await post('/sim/usb?n=1&on=1');
  const idle = page.locator('.drv[data-usb="1"]');
  await expect(idle).toContainText('Not a memory card', { timeout: 15000 });
  await page.waitForTimeout(6000); // a few watcher passes
  expect(fs.existsSync(path.join(root, 'usb1', 'memcard'))).toBe(false);
  await shot(page, 'second-drive-idle.png');

  await idle.getByRole('button', { name: 'Use USB 1 as a memory card' }).click();
  await expect(page.locator('#chipName')).toHaveText('2 cards', { timeout: 15000 });
  await expect.poll(async () => (await api('/api/mc/status')).drives.map(d => d.saves).join(), { timeout: 30000 }).toBe('7,7');
  for (const f of ['10000000/PPSA02530/sdimg_RETURNAL0000', '10000000/CUSA07408/sdimg_GOWSAVE0000', '10000000/CUSA07408/GOWSAVE0000.bin', '1b2c3d4e/PPSA08338/sdimg_STELLAR0000'])
    expect(fs.readFileSync(cardOn(1, f)).equals(fs.readFileSync(card(f)))).toBe(true);
  await expect(page.locator('.drv[data-usb="all"]')).toContainText('14 copies');
  await cdGone(page);
  await shot(page, 'two-cards-dialog.png');
  await page.locator('#cardsD .x').click();

  // every card: each copy says which card it is on
  await toCard(page);
  await expect(page.locator('#nCard')).toHaveText('14');
  const returnal = game(page, 'Returnal');
  await expect(returnal.locator('.sv')).toHaveCount(2);
  await expect(returnal.locator('.sv[data-usb="0"]')).toContainText('on USB 0');
  await expect(returnal.locator('.sv[data-usb="1"]')).toContainText('on USB 1');
  await shot(page, 'two-cards.png');
  // one card
  await page.click('#chip');
  await page.getByRole('button', { name: 'Show USB 1' }).click();
  await expect(page.locator('#cardsD')).toBeHidden();
  await expect(page.locator('#chipName')).toHaveText('USB 1');
  await expect(page.locator('.sv')).toHaveCount(7);
  await expect(page.locator('.sv[data-usb="0"]')).toHaveCount(0);
  // the console, every card: one mark while the cards agree
  await page.click('#chip');
  await page.getByRole('button', { name: 'Show every card' }).click();
  await toConsole(page);
  await expect(states(page, 'synced')).toHaveCount(7);
  await expect(states(page, 'synced').first()).toHaveText('On every card');
});

test('with two cards, backup, import and delete act on the one that is selected', async ({ page }) => {
  await startSim();
  await fast();
  await post('/sim/usb?n=1&on=1');
  await post('/api/mc/card_init?usb=1');
  await cardsInUse(2);
  await expect.poll(async () => (await api('/api/mc/status')).drives.map(d => d.saves).join(), { timeout: 30000 }).toBe('7,7');
  await post('/api/mc/settings', { enabled: false });
  const rel = '1b2c3d4e/PPSA08338/sdimg_STELLAR0000';
  fs.writeFileSync(home('1b2c3d4e/savedata_prospero/PPSA08338/sdimg_STELLAR0000'), Buffer.concat([Buffer.from([2]), Buffer.from('only on the second card')]));

  await page.goto(base);
  await page.click('#chip');
  await page.getByRole('button', { name: 'Show USB 1' }).click();
  const row = game(page, 'Stellar Blade').locator('.sv');
  await expect(row.locator('.state')).toHaveText('Waiting to copy', { timeout: 30000 });
  await row.getByRole('button', { name: 'Back up' }).click();
  await expect.poll(() => fs.readFileSync(cardOn(1, rel)).toString('latin1'), { timeout: 30000 }).toContain('only on the second card');
  await expect(row.locator('.state')).toHaveText('On the card', { timeout: 30000 });
  expect(fs.readFileSync(card(rel)).toString('latin1')).not.toContain('only on the second card');
  // seen across both cards, the save is on one and behind on the other
  await page.click('#chip');
  await page.getByRole('button', { name: 'Show every card' }).click();
  await expect(row.locator('.state[data-usb="0"]')).toHaveText('USB 0: waiting to copy');
  await expect(row.locator('.state[data-usb="1"]')).toHaveText('USB 1: on the card');
  await shot(page, 'two-cards-console.png');

  // import the usb1 copy into the other profile
  await toCard(page);
  await game(page, 'Stellar Blade').locator('.sv[data-usb="1"]').getByRole('button', { name: 'Import' }).click();
  await expect(page.locator('#dMeta')).toContainText('on USB 1');
  await pickProfile(page, 'heyde');
  await page.click('#dGo');
  await expect(page.locator('#imp')).toBeHidden({ timeout: 15000 });
  expect(fs.readFileSync(home('10000000/savedata_prospero/PPSA08338/sdimg_STELLAR0000')).toString('latin1')).toContain('only on the second card');

  // delete the usb1 copy only
  const copy = game(page, 'Stellar Blade').locator('.sv[data-usb="1"]');
  await copy.locator('.del').click();
  await copy.locator('.del').click();
  await expect(copy).toHaveCount(0);
  expect(fs.existsSync(cardOn(1, rel))).toBe(false);
  expect(fs.existsSync(card(rel))).toBe(true);
});

test('a card can be named, and keeps the name when it is plugged in again', async ({ page }) => {
  await startSim();
  await synced(7);
  await page.goto(base);
  await cdGone(page);
  await page.click('#chip');
  page.once('dialog', d => d.accept('  Travel card '));
  await page.getByRole('button', { name: 'Rename USB 0' }).click();
  await expect(page.locator('.drv[data-usb="0"] b')).toHaveText('Travel card');
  await expect(page.locator('#chipName')).toHaveText('Travel card');
  expect(fs.readFileSync(card('label.txt'), 'utf8')).toBe('Travel card');
  await post('/sim/usb?n=0&on=0');
  await expect(page.locator('#chipName')).toHaveText('No card', { timeout: 15000 });
  await post('/sim/usb?n=0&on=1');
  await expect(page.locator('.drv[data-usb="0"] b')).toHaveText('Travel card', { timeout: 15000 });
  // the name is text, whatever it contains
  page.once('dialog', d => d.accept('<b>x</b>'));
  await page.getByRole('button', { name: 'Rename Travel card' }).click();
  await expect(page.locator('.drv[data-usb="0"] b').first()).toHaveText('<b>x</b>');
});

test('"every drive" in the settings turns a new drive into a card by itself', async ({ page }) => {
  await startSim();
  await synced(7);
  await page.goto(base);
  await page.click('#gear');
  await page.check('#cAll');
  await page.click('#saveSet');
  await post('/sim/usb?n=2&on=1');
  await expect(page.locator('#setD')).toBeHidden();
  await expect(page.locator('#nCard')).toHaveText('14', { timeout: 30000 });
  await cdGone(page);
  await page.click('#chip');
  await expect(page.locator('.drv[data-usb="2"]')).toContainText('7 saves', { timeout: 30000 });
  expect(fs.existsSync(cardOn(2, '10000000/PPSA02530/sdimg_RETURNAL0000'))).toBe(true);
});

// What an icon canvas currently shows: how many pixels are painted, and a checksum of them.
const iconState = (page, usb) => page.evaluate(u => {
  const cv = document.querySelector(u === 'chip' ? '#chipCard canvas.mc3d' : `.drv[data-usb="${u}"] canvas.mc3d`);
  if (!cv) return null;
  const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
  let painted = 0, sum = 0;
  for (let i = 0; i < d.length; i += 4) { if (d[i + 3] > 40) painted++; sum = (sum * 31 + d[i] + d[i + 1] * 3 + d[i + 3] * 7) >>> 0; }
  return { painted, sum, area: cv.width * cv.height, dim: cv.classList.contains('dim') };
}, usb);

// One card in the top bar, one per drive in the dialog: usb0 and usb1 are cards, usb2 is not.
async function threeDrives(page) {
  await startSim();
  await synced(7);
  await post('/sim/usb?n=1&on=1');
  await post('/api/mc/card_init?usb=1');
  await cardsInUse(2);
  await post('/sim/usb?n=2&on=1');
  await page.goto(base);
  await expect(page.locator('#nCard')).toHaveText('14', { timeout: 30000 });
  await cdGone(page);
}

test('every memory card is a turning 3D card', async ({ page }) => {
  await threeDrives(page);
  await page.waitForFunction(() => window.mcIcons3d === true);
  await expect.poll(async () => (await iconState(page, 'chip')).painted, { timeout: 10000 }).toBeGreaterThan(300);
  expect((await iconState(page, 0)).painted).toBeLessThan(await page.evaluate(() => 208 * 272)); // the dialog is closed: nothing 3D is drawn in it
  await page.click('#chip');
  await expect(page.locator('canvas.mc3d')).toHaveCount(4); // the top bar, usb0, usb1, and the drive that is not a card
  for (const usb of ['chip', 0, 1]) {
    await expect.poll(async () => (await iconState(page, usb)).painted, { timeout: 10000 }).toBeGreaterThan(300);
    const a = await iconState(page, usb);
    expect(a.painted).toBeLessThan(a.area); // a card on a clear background, not a filled box
    await page.waitForTimeout(500);
    expect((await iconState(page, usb)).sum).not.toBe(a.sum); // it turns
  }
  // the drive that is not a card: drawn, dimmed, standing still
  await expect.poll(async () => (await iconState(page, 2)).painted, { timeout: 10000 }).toBeGreaterThan(300);
  const idle = await iconState(page, 2);
  expect(idle.dim).toBe(true);
  await page.waitForTimeout(500);
  expect((await iconState(page, 2)).sum).toBe(idle.sum);
  // rows are rebuilt when a drive changes; the icons must survive that instead of restarting
  await page.evaluate(() => { document.querySelector('.drv[data-usb="1"] canvas.mc3d').dataset.kept = 'yes'; });
  // the card's name is written on its label
  page.once('dialog', d => d.accept('Travel card'));
  await page.getByRole('button', { name: 'Rename USB 1' }).click();
  await expect.poll(() => page.evaluate(() => window.mcIcons.get(1).text)).toBe('Travel card');
  await expect(page.locator('.drv[data-usb="1"] canvas.mc3d')).toHaveAttribute('data-kept', 'yes');
  expect(await page.evaluate(() => window.mcIcons.size)).toBe(4);
  // pulling a drive drops its icon
  await post('/sim/usb?n=2&on=0');
  await expect(page.locator('canvas.mc3d')).toHaveCount(3, { timeout: 15000 });
  expect(await page.evaluate(() => window.mcIcons.has(2))).toBe(false);
  if (SHOTS) {
    await page.evaluate(() => { [['chip', -0.5], [0, -0.45], [1, 0.4]].forEach(([k, a]) => { const e = window.mcIcons.get(k); e.angle = a; e.dirty = true; }); });
    await page.waitForTimeout(400);
    await shot(page, 'icons-3d.png');
  }
});

test('with reduced motion the card icons stand still', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await startSim();
  await synced(7);
  await page.goto(base);
  await page.waitForFunction(() => window.mcIcons3d === true);
  await expect.poll(async () => (await iconState(page, 'chip')).painted, { timeout: 10000 }).toBeGreaterThan(300);
  const a = await iconState(page, 'chip');
  await page.waitForTimeout(700);
  expect((await iconState(page, 'chip')).sum).toBe(a.sum);
});

test('without three.js the cards fall back to a flat card and the page still works', async ({ page }) => {
  await page.route('**/three.module.min.js*', route => route.abort());
  await startSim();
  await synced(7);
  await page.goto(base);
  await expect(page.locator('.game')).toHaveCount(5);
  expect(await page.evaluate(() => window.mcIcons3d)).toBeUndefined();
  const flat = await iconState(page, 'chip');
  expect(flat.painted).toBeGreaterThan(300);
  await page.waitForTimeout(500);
  expect((await iconState(page, 'chip')).sum).toBe(flat.sum);
  await expect(page.locator('#nCard')).toHaveText('7');
});

test('three.js is served by the console itself, compressed', async () => {
  await startSim();
  const r = await fetch(base + '/three.module.min.js?v=160');
  expect(r.status).toBe(200);
  expect(r.headers.get('content-encoding')).toBe('gzip');
  expect(r.headers.get('content-type')).toContain('javascript');
  expect((await r.text()).startsWith('/**\n * @license\n * Copyright 2010-2023 Three.js Authors')).toBe(true);
});

// The PS5's own browser has no WebGL at all: no WebGLRenderingContext, every getContext('webgl*') is null.
const noWebGL = page => page.addInitScript(() => {
  delete window.WebGLRenderingContext; delete window.WebGL2RenderingContext;
  const get = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (t, ...a) { return /webgl/.test(t) ? null : get.call(this, t, ...a); };
});

test('without WebGL (the PS5 browser) the cards still turn, from pre-rendered frames, with their names', async ({ page }) => {
  const urls = [];
  page.on('request', r => urls.push(r.url()));
  await noWebGL(page);
  await threeDrives(page);
  await page.waitForFunction(() => window.mcSprites && window.mcSprites.ready);
  expect(await page.evaluate(() => window.mcIcons3d)).toBeUndefined();
  expect(urls.some(u => u.includes('three.module'))).toBe(false); // three.js is not even fetched
  await page.click('#chip');
  await expect(page.locator('canvas.mc3d')).toHaveCount(4);
  for (const usb of ['chip', 0, 1, 2]) {
    await expect.poll(async () => (await iconState(page, usb)).painted, { timeout: 10000 }).toBeGreaterThan(300);
    const a = await iconState(page, usb);
    expect(a.painted).toBeLessThan(a.area);
    await page.waitForTimeout(500);
    if (usb === 2) expect((await iconState(page, usb)).sum).toBe(a.sum); // idle drive: dimmed, still
    else expect((await iconState(page, usb)).sum).not.toBe(a.sum);    // cards turn
  }
  expect((await iconState(page, 2)).dim).toBe(true);
  // the name is written on the label: same frame, with and without a name
  await page.evaluate(() => { for (const k of [0, 1]) { const e = window.mcIcons.get(k); e.angle = 0.2; e.dirty = true; } });
  await page.waitForTimeout(300);
  const plain = await iconState(page, 0);
  page.once('dialog', d => d.accept('Travel card'));
  await page.getByRole('button', { name: 'Rename USB 1' }).click();
  await expect.poll(() => page.evaluate(() => window.mcIcons.get(1).text)).toBe('Travel card');
  await page.waitForTimeout(300);
  const named = await iconState(page, 1);
  expect(named.sum).not.toBe(plain.sum);
  await shot(page, 'icons-sprites.png');
});

test('without WebGL and with reduced motion the cards stand still', async ({ page }) => {
  await noWebGL(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await startSim();
  await synced(7);
  await page.goto(base);
  await page.waitForFunction(() => window.mcSprites && window.mcSprites.ready);
  await expect.poll(async () => (await iconState(page, 'chip')).painted, { timeout: 10000 }).toBeGreaterThan(300);
  const a = await iconState(page, 'chip');
  await page.waitForTimeout(700);
  expect((await iconState(page, 'chip')).sum).toBe(a.sum);
});

test('the card frames are served by the console itself', async () => {
  await startSim();
  const r = await fetch(base + '/cards.webp?v=96');
  expect(r.status).toBe(200);
  expect(r.headers.get('content-type')).toBe('image/webp');
  const b = Buffer.from(await r.arrayBuffer());
  expect(b.subarray(0, 4).toString()).toBe('RIFF');
  expect(b.subarray(8, 12).toString()).toBe('WEBP');
});

test('the page stays light: nothing from outside the console, no blur, no animation but the CD', async ({ page }) => {
  const urls = [];
  page.on('request', r => urls.push(r.url()));
  await startSim();
  await synced(7);
  await page.goto(base);
  await expect(page.locator('.game')).toHaveCount(5);
  await cdGone(page);
  await page.waitForTimeout(2500);
  expect(urls.filter(u => !u.startsWith(base))).toEqual([]); // no web fonts or CDNs
  expect(urls.filter(u => !/\/($|\?|api\/|three\.module\.min\.js|cards\.webp)/.test(u.slice(base.length)))).toEqual([]);
  const css = await page.evaluate(() => ({
    blur: [...document.querySelectorAll('*')].filter(e => {
      const c = getComputedStyle(e);
      return (c.backdropFilter && c.backdropFilter !== 'none') || (c.webkitBackdropFilter && c.webkitBackdropFilter !== 'none');
    }).length,
    anims: document.getAnimations().map(a => a.animationName || a.constructor.name),
  }));
  expect(css.blur).toBe(0);
  expect(css.anims).toEqual([]); // the CD only spins while something is copied
  expect(await page.evaluate(() => document.fonts.check('16px Rubik') && [...document.fonts].map(f => f.status).join())).toBe('loaded'); // the font is in the page
});

test('the grainy waves cover the window in warm and blue, below the top bar and never behind text', async ({ page }) => {
  await startSim();
  await synced(7);
  await page.goto(base);
  await cdGone(page);
  const look = () => page.evaluate(() => {
    const cv = document.getElementById('waves'), r = cv.getBoundingClientRect(), c = cv.getContext('2d'), w = cv.width, h = cv.height;
    let top = h, bottom = 0, warm = 0, blue = 0, rough = 0, lit = 0;
    for (let t = 0; t < 300; t += 5) { // five minutes of drifting
      mcWaves.at(t);
      const d = c.getImageData(0, 0, w, h).data;
      const a = d.findIndex((v, i) => i % 4 === 3 && v), z = d.findLastIndex((v, i) => i % 4 === 3 && v);
      top = Math.min(top, Math.floor(a / 4 / w)); bottom = Math.max(bottom, Math.floor(z / 4 / w));
      if (t) continue;
      for (let i = 0; i < d.length - 4; i += 4) if (d[i + 3] > 60) {
        lit++; if (d[i] > d[i + 2] + 40) warm++; if (d[i + 2] > d[i] + 40) blue++;
        if (Math.abs(d[i + 3] - d[i + 7]) > 25) rough++; // the grain: neighbours differ
      }
    }
    // everything with words in it has something opaque between it and the waves
    const solid = e => { for (; e && e !== document.body; e = e.parentElement) { const c = getComputedStyle(e); if (c.backgroundImage !== 'none' || !/^rgba\(.*, 0\)$|transparent/.test(c.backgroundColor)) return true; } return false; };
    const bare = [...document.querySelectorAll('.top *, main *')].filter(e => e.offsetParent && [...e.childNodes].some(n => n.nodeType === 3 && n.data.trim()) && !solid(e)).map(e => e.textContent);
    const k = r.height / h;
    return { covers: r.width >= innerWidth && r.height >= innerHeight, dot: r.width / w, top: top * k, bottom: (bottom + 1) * k, height: innerHeight, bar: document.querySelector('.top').offsetHeight, warm: warm / lit, blue: blue / lit, rough: rough / lit, bare };
  });
  for (const [width, height] of [[390, 844], [1440, 900], [1920, 1080]]) {
    await page.setViewportSize({ width, height });
    await expect.poll(() => page.evaluate(() => { const r = document.getElementById('waves').getBoundingClientRect(); return r.width >= innerWidth && r.width < innerWidth + 8 && r.height >= innerHeight; })).toBe(true);
    const l = await look();
    expect(l.covers).toBe(true);
    expect(Number.isInteger(l.dot)).toBe(true); // whole pixels, so the grain stays crisp
    expect(l.top).toBeGreaterThanOrEqual(l.bar);
    expect(l.bottom).toBeLessThan(l.height);
    expect(l.warm).toBeGreaterThan(0.2);
    expect(l.blue).toBeGreaterThan(0.2);
    expect(l.rough).toBeGreaterThan(0.3);
    expect(l.bare).toEqual([]);
  }
  await page.fill('#q', 'nothing like it');
  await expect(page.locator('#empty')).toBeVisible();
  expect((await look()).bare).toEqual([]);
});

test('the waves drift, and stand still for the CD, a hidden tab, reduced motion and more contrast', async ({ page }) => {
  await startSim();
  await synced(7);
  await page.goto(base);
  await cdGone(page);
  const moves = () => page.evaluate(async () => {
    const cv = document.getElementById('waves'), wait = ms => new Promise(r => setTimeout(r, ms));
    await wait(150); // whatever was already on its way
    const a = cv.toDataURL(); await wait(1200); return cv.toDataURL() !== a;
  });
  expect(await moves()).toBe(true);
  await page.evaluate(() => document.getElementById('cd').showModal());
  expect(await moves()).toBe(false);
  await page.evaluate(() => document.getElementById('cd').close());
  expect(await moves()).toBe(true);
  await page.evaluate(() => Object.defineProperty(document, 'hidden', { value: true, configurable: true }));
  expect(await moves()).toBe(false);
  await page.evaluate(() => { delete document.hidden; });
  expect(await moves()).toBe(true);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await moves()).toBe(false);
  await page.emulateMedia({ reducedMotion: 'no-preference', contrast: 'more' });
  expect(await moves()).toBe(false);
  await expect(page.locator('#waves')).toBeHidden();
  await page.emulateMedia({ contrast: 'no-preference' });
  expect(await moves()).toBe(true);
});

test('nothing sticks out, from a small phone to a narrow window', async ({ page }) => {
  await startSim();
  await synced(7);
  await post('/sim/usb?n=1&on=1');
  await post('/api/mc/card_init?usb=1');
  await cardsInUse(2);
  await post('/api/mc/label?usb=1&name=' + encodeURIComponent('A rather long name for a card'));
  await page.goto(base);
  await expect(page.locator('#nCard')).toHaveText('14', { timeout: 30000 });
  await cdGone(page);
  for (const width of [320, 390, 768, 1024, 1180, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    for (const side of ['#sideCard', '#sideConsole']) {
      await page.click(side);
      const bad = await page.evaluate(() => {
        const out = [...document.querySelectorAll('.top *, #list *')].filter(e => e.offsetParent && !e.closest('.sr') && e.getBoundingClientRect().right > innerWidth + 0.5).map(e => e.className || e.tagName);
        if (document.documentElement.scrollWidth > innerWidth) out.push('page scrolls sideways');
        if (document.querySelector('.top').offsetHeight > 200) out.push('top bar is ' + document.querySelector('.top').offsetHeight + ' tall');
        for (const b of document.querySelectorAll('.btn, .sides button')) if (b.offsetParent && b.offsetHeight < 44) out.push('small button ' + b.textContent);
        return out;
      });
      expect(bad, width + ' ' + side).toEqual([]);
      if (width === 390) await shot(page, side.slice(5).toLowerCase() + '-phone.png');
    }
    await toCard(page);
    const del = page.locator('.del').first(); // "Delete?" fits where the bin was
    await del.click();
    expect(await del.evaluate(e => e.scrollWidth <= e.clientWidth + 1 && e.getBoundingClientRect().right <= innerWidth), 'delete at ' + width).toBe(true);
    await page.click('#chip');
    expect(await page.evaluate(() => { const d = document.getElementById('cardsD'); return d.scrollWidth <= d.clientWidth; }), 'cards at ' + width).toBe(true);
    if (width === 390) await shot(page, 'cards-phone.png');
    await page.keyboard.press('Escape');
  }
});
