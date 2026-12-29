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
let sim, root, base, port = 18200;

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
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name), fullPage: true }); };

test.afterEach(async () => {
  if (sim) sim.kill();
  if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
});

test('the card tab lists what was mirrored, grouped by game', async ({ page }) => {
  await startSim();
  await synced(7);
  await page.goto(base);
  await expect(page.locator('#cardpill')).toContainText('usb0');
  await expect(page.locator('#sCard')).toHaveText('7');
  await expect(page.locator('#sSync')).toHaveText('7');
  await expect(page.locator('#sWait')).toHaveText('0');
  await expect(page.locator('.game')).toHaveCount(5);
  const got = page.locator('.game', { hasText: 'Ghost of Tsushima' });
  await expect(got.locator('.srow')).toHaveCount(2); // the sce_bu system copy is not mirrored
  await expect(got).toContainText('Autosave');
  await expect(got).toContainText('from heyde');
  await expect(page.locator('.game', { hasText: 'Stellar Blade' })).toContainText('from player-two');
  await expect(page.locator('.game', { hasText: 'God of War' })).toContainText('PS4');
  await expect(page.locator('#watchText')).toContainText('Watching 7 saves');
  await expect(page.locator('#term')).toContainText('memory card ready on usb0');
  // bytes on the card are the bytes on the console
  expect(fs.readFileSync(card('10000000/PPSA02530/sdimg_RETURNAL0000')).equals(
    fs.readFileSync(home('10000000/savedata_prospero/PPSA02530/sdimg_RETURNAL0000')))).toBe(true);
  expect(fs.existsSync(card('10000000/CUSA07408/GOWSAVE0000.bin'))).toBe(true);
  await page.fill('#q', 'stellar');
  await expect(page.locator('.game')).toHaveCount(1);
  await page.fill('#q', '');
  await shot(page, 'card-desktop.png');
});

test('a save that changes is picked up and copied without being asked', async ({ page }) => {
  await startSim();
  await fast();
  await synced(7);
  await page.goto(base);
  await page.click('button[data-tab=console]');
  const row = page.locator('.srow', { hasText: 'Slot 1' }).filter({ hasText: 'heyde' }).first();
  await expect(page.locator('.chip.ok')).toHaveCount(7);
  const save = home('10000000/savedata_prospero/PPSA02530/sdimg_RETURNAL0000');
  fs.writeFileSync(save, Buffer.concat([Buffer.from([2]), Buffer.from('a brand new run of the game')]));
  await expect.poll(() => fs.readFileSync(card('10000000/PPSA02530/sdimg_RETURNAL0000')).toString('latin1'), { timeout: 30000 })
    .toContain('a brand new run');
  expect(fs.existsSync(card('10000000/PPSA02530/sdimg_RETURNAL0000.prev'))).toBe(true);
  await expect(page.locator('#term')).toContainText('heyde: Returnal / sdimg_RETURNAL0000');
  await expect(row).toBeVisible();
  await shot(page, 'console-desktop.png');
});

test('the status line switches automatic backup off and on', async ({ page }) => {
  await startSim();
  await fast();
  await synced(7);
  await page.goto(base);
  const btn = page.locator('#autoBtn');
  await expect(btn).toHaveText('TURN OFF AUTO BACKUP');
  await btn.click();
  await expect(page.locator('#watchText')).toContainText('Automatic backup is off');
  await expect(btn).toHaveText('TURN ON AUTO BACKUP');
  const cfg = () => JSON.parse(fs.readFileSync(path.join(root, 'data/config.json'), 'utf8'));
  expect(cfg().enabled).toBe(false);
  expect(cfg().settle_seconds).toBe(1); // other settings are left as they were
  await page.click('#set summary');
  await expect(page.locator('#cEnabled')).not.toBeChecked();

  // A changed save stays on the console while it is off.
  const save = home('1b2c3d4e/savedata_prospero/PPSA08338/sdimg_STELLAR0000');
  fs.writeFileSync(save, Buffer.concat([Buffer.from([3]), Buffer.from('not mirrored')]));
  await page.waitForTimeout(5000);
  const st = await api('/api/mc/status');
  expect(st.watcher.waiting).toBeGreaterThan(0);
  await shot(page, 'auto-off.png');

  await btn.click();
  await expect(btn).toHaveText('TURN OFF AUTO BACKUP');
  await expect(page.locator('#cEnabled')).toBeChecked();
  expect(cfg().enabled).toBe(true);
  await synced(7);
});

test('manual backup works with automatic backup switched off', async ({ page }) => {
  await startSim();
  await fast();
  await synced(7);
  await page.goto(base);
  await page.click('#set summary');
  await page.uncheck('#cEnabled');
  await page.click('#saveSet');
  await expect(page.locator('#watchText')).toContainText('Automatic backup is off');
  expect(JSON.parse(fs.readFileSync(path.join(root, 'data/config.json'), 'utf8')).enabled).toBe(false);

  const save = home('1b2c3d4e/savedata_prospero/PPSA08338/sdimg_STELLAR0000');
  fs.writeFileSync(save, Buffer.concat([Buffer.from([2]), Buffer.from('manual only')]));
  await page.click('button[data-tab=console]');
  const row = page.locator('.game', { hasText: 'Stellar Blade' }).locator('.srow');
  await expect(row.locator('.chip')).toHaveText('WAITING', { timeout: 30000 });
  await page.waitForTimeout(5000); // several watcher passes: still not copied
  expect(fs.readFileSync(card('1b2c3d4e/PPSA08338/sdimg_STELLAR0000')).toString('latin1')).not.toContain('manual only');
  await row.getByRole('button', { name: 'BACK UP' }).click();
  await expect.poll(() => fs.readFileSync(card('1b2c3d4e/PPSA08338/sdimg_STELLAR0000')).toString('latin1'), { timeout: 30000 })
    .toContain('manual only');
  await expect(row.locator('.chip')).toHaveText('ON CARD', { timeout: 30000 });
  await expect(page.locator('#term')).toContainText('manual: player-two: Stellar Blade / sdimg_STELLAR0000');
});

test('a card save is imported into the profile that was picked', async ({ page }) => {
  await startSim();
  await synced(7);
  await page.goto(base);
  const target = home('10000000/savedata_prospero/PPSA08338/sdimg_STELLAR0000');
  expect(fs.existsSync(target)).toBe(false);
  await page.locator('.game', { hasText: 'Stellar Blade' }).getByRole('button', { name: 'IMPORT' }).click();
  await expect(page.locator('#veil')).toBeVisible();
  await expect(page.locator('#dTitle')).toContainText('Stellar Blade');
  await expect(page.locator('#dGo')).toBeDisabled(); // two profiles: one has to be chosen
  await expect(page.locator('#dUsers button')).toHaveCount(2);
  await expect(page.locator('#dPrevBox')).toBeHidden(); // nothing older to go back to
  await shot(page, 'import-dialog.png');
  await page.locator('#dUsers button', { hasText: 'heyde' }).click();
  await expect(page.locator('#dWarn')).toBeHidden();
  await page.click('#dGo');
  await expect(page.locator('#veil')).toBeHidden({ timeout: 15000 });
  expect(fs.readFileSync(target).equals(fs.readFileSync(card('1b2c3d4e/PPSA08338/sdimg_STELLAR0000')))).toBe(true);
  await expect(page.locator('#term')).toContainText('1b2c3d4e/PPSA08338/sdimg_STELLAR0000 imported to heyde');
  expect(fs.existsSync(path.join(root, 'data/import'))).toBe(false); // staging is cleaned up
  // the imported save now belongs to heyde on the console, and gets mirrored for heyde too
  await page.click('button[data-tab=console]');
  await expect(page.locator('.game', { hasText: 'Stellar Blade' }).locator('.srow')).toHaveCount(2);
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
  await page.locator('.game', { hasText: "Astro's Playroom" }).locator('.srow', { hasText: 'from heyde' })
    .getByRole('button', { name: 'IMPORT' }).click();
  await page.locator('#dUsers button', { hasText: 'heyde' }).click();
  await expect(page.locator('#dWarn')).toContainText('already has this save');
  await expect(page.locator('#dGo')).toHaveText('REPLACE & IMPORT ▸');
  await page.check('#dPrev');
  await page.click('#dGo');
  await expect(page.locator('#veil')).toBeHidden({ timeout: 15000 });
  expect(fs.readFileSync(save).equals(original)).toBe(true);
});

test('auto backup is on from the start, pauses during an import and goes back on', async ({ page }) => {
  await startSim(['--import-ms', '6000']);
  expect(fs.existsSync(path.join(root, 'data/config.json'))).toBe(false); // nothing configured yet
  expect((await api('/api/mc/settings')).settings.enabled).toBe(true);
  await fast();
  await synced(7);
  await page.goto(base);
  await page.locator('.game', { hasText: 'Stellar Blade' }).getByRole('button', { name: 'IMPORT' }).click();
  await page.locator('#dUsers button', { hasText: 'heyde' }).click();
  await expect(page.locator('#dAuto')).toBeVisible();
  await shot(page, 'import-pause-dialog.png');
  await page.click('#dGo');
  await expect(page.locator('#watchText')).toContainText('Automatic backup is paused');
  await shot(page, 'import-paused.png');
  // a save that changes meanwhile waits for the import to end
  const rel = '10000000/PPSA02530/sdimg_RETURNAL0000';
  fs.writeFileSync(home('10000000/savedata_prospero/PPSA02530/sdimg_RETURNAL0000'), '\x02changed during the import');
  await page.waitForTimeout(3500);
  expect((await api('/api/mc/status')).watcher.paused).toBe(true);
  expect(fs.readFileSync(card(rel)).toString('latin1')).not.toContain('changed during');
  await expect(page.locator('#veil')).toBeHidden({ timeout: 15000 });
  const w = (await api('/api/mc/status')).watcher;
  expect([w.enabled, w.paused]).toEqual([true, false]);
  await expect(page.locator('#watchText')).toContainText('Watching');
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
  await expect(page.locator('#watchText')).toContainText('playing Stellar Blade');
  await page.locator('.game', { hasText: 'Stellar Blade' }).getByRole('button', { name: 'IMPORT' }).click();
  await page.locator('#dUsers button', { hasText: 'heyde' }).click();
  await page.click('#dGo');
  await expect(page.locator('#dErr')).toContainText('That game is running');
  expect(fs.existsSync(home('10000000/savedata_prospero/PPSA08338/sdimg_STELLAR0000'))).toBe(false);
});

test('deleting from the card needs a second click', async ({ page }) => {
  await startSim();
  await synced(7);
  await post('/api/mc/settings', { enabled: false });
  await page.goto(base);
  const game = page.locator('.game', { hasText: 'Returnal' });
  await game.locator('.btn.danger').click();
  await expect(game.locator('.btn.danger')).toHaveText('DELETE?');
  expect(fs.existsSync(card('10000000/PPSA02530/sdimg_RETURNAL0000'))).toBe(true);
  await game.locator('.btn.danger').click();
  await expect(page.locator('.game', { hasText: 'Returnal' })).toHaveCount(0);
  expect(fs.existsSync(card('10000000/PPSA02530'))).toBe(false);
  expect(fs.existsSync(home('10000000/savedata_prospero/PPSA02530/sdimg_RETURNAL0000'))).toBe(true);
  await page.click('button[data-tab=console]');
  await expect(page.locator('.game', { hasText: 'Returnal' }).locator('.chip')).toHaveText('NOT ON CARD');
});

test('without a drive nothing is written, and plugging one in starts the mirror', async ({ page }) => {
  await startSim(['--no-usb']);
  await page.goto(base);
  await expect(page.locator('#cardpill')).toContainText('no USB drive');
  await expect(page.locator('.empty')).toContainText('No USB drive connected');
  await page.click('button[data-tab=console]');
  await expect(page.locator('.chip').first()).toHaveText('NO CARD');
  await expect(page.locator('#backupAll')).toBeDisabled();
  expect(fs.existsSync(path.join(root, 'usb0', 'memcard'))).toBe(false);
  await shot(page, 'no-drive.png');
  await post('/sim/usb?n=0&on=1');
  await expect(page.locator('#cardpill')).toContainText('usb0', { timeout: 15000 });
  await synced(7);
  await page.click('button[data-tab=card]');
  await expect(page.locator('.game')).toHaveCount(5, { timeout: 30000 });
});

test('names from the console are shown as text, never as markup', async ({ page }) => {
  await startSim(['--no-usb']);
  fs.writeFileSync(home('1b2c3d4e/username.dat'), '<img src=x>');
  await post('/sim/usb?n=0&on=1');
  await synced(7);
  await page.goto(base);
  await expect(page.locator('.game', { hasText: 'Stellar Blade' })).toContainText('from <img src=x>');
  expect(await page.locator('.list img[src="x"], #term img').count()).toBe(0);
});

test('a second drive is left alone until it is made a card, then gets every save', async ({ page }) => {
  await startSim();
  await synced(7);
  await page.goto(base);
  await expect(page.locator('.slot')).toHaveCount(1); // one drive, one card
  await post('/sim/usb?n=1&on=1');
  const idle = page.locator('.slot.idle[data-usb="1"]');
  await expect(idle).toContainText('not a memory card', { timeout: 15000 });
  await page.waitForTimeout(6000); // a few watcher passes
  expect(fs.existsSync(path.join(root, 'usb1', 'memcard'))).toBe(false);
  await shot(page, 'second-drive-idle.png');

  await idle.getByRole('button', { name: 'USE AS CARD' }).click();
  await expect(page.locator('.slot[data-usb="all"]')).toContainText('2 cards', { timeout: 15000 });
  await expect(page.locator('#cardpill')).toContainText('2 · usb0, usb1');
  await expect.poll(async () => (await api('/api/mc/status')).drives.map(d => d.saves).join(), { timeout: 30000 }).toBe('7,7');
  for (const f of ['10000000/PPSA02530/sdimg_RETURNAL0000', '10000000/CUSA07408/sdimg_GOWSAVE0000', '10000000/CUSA07408/GOWSAVE0000.bin', '1b2c3d4e/PPSA08338/sdimg_STELLAR0000'])
    expect(fs.readFileSync(cardOn(1, f)).equals(fs.readFileSync(card(f)))).toBe(true);
  await expect(page.locator('#lCard')).toHaveText('ON 2 CARDS');
  await expect(page.locator('#sCard')).toHaveText('14');
  await expect(page.locator('#sSync')).toHaveText('7');
  await expect(page.locator('#watchText')).toContainText('2 cards');

  // every card: each copy says which card it is on
  const returnal = page.locator('.game', { hasText: 'Returnal' });
  await expect(returnal.locator('.srow')).toHaveCount(2);
  await expect(returnal.locator('.srow[data-usb="0"] .chip')).toHaveText('usb0');
  await expect(returnal.locator('.srow[data-usb="1"] .chip')).toHaveText('usb1');
  await shot(page, 'two-cards.png');
  // one card
  await page.locator('.slot[data-usb="1"]').click();
  await expect(page.locator('.srow')).toHaveCount(7);
  await expect(page.locator('.srow[data-usb="0"]')).toHaveCount(0);
  await expect(page.locator('#sCard')).toHaveText('7');
  await expect(page.locator('#lCard')).toHaveText('ON CARD');
  // console tab, every card: one mark per card
  await page.locator('.slot[data-usb="all"]').click();
  await page.click('button[data-tab=console]');
  await expect(page.locator('.chip[data-usb="0"][data-state="synced"]')).toHaveCount(7);
  await expect(page.locator('.chip[data-usb="1"][data-state="synced"]')).toHaveCount(7);
  await shot(page, 'two-cards-console.png');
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
  await page.locator('.slot[data-usb="1"]').click();
  await page.click('button[data-tab=console]');
  await expect(page.locator('#backupAll')).toHaveText('BACK UP ALL TO USB1 ▸');
  const row = page.locator('.game', { hasText: 'Stellar Blade' }).locator('.srow');
  await expect(row.locator('.chip')).toHaveText('WAITING', { timeout: 30000 });
  await row.getByRole('button', { name: 'BACK UP' }).click();
  await expect.poll(() => fs.readFileSync(cardOn(1, rel)).toString('latin1'), { timeout: 30000 }).toContain('only on the second card');
  await expect(row.locator('.chip')).toHaveText('ON CARD', { timeout: 30000 });
  expect(fs.readFileSync(card(rel)).toString('latin1')).not.toContain('only on the second card');
  await expect(page.locator('#term')).toContainText('sdimg_STELLAR0000 -> usb1');
  // seen across both cards, the save is on one and behind on the other
  await page.locator('.slot[data-usb="all"]').click();
  await expect(row.locator('.chip[data-usb="0"]')).toHaveAttribute('data-state', 'pending');
  await expect(row.locator('.chip[data-usb="1"]')).toHaveAttribute('data-state', 'synced');

  // import the usb1 copy into the other profile
  await page.click('button[data-tab=card]');
  await page.locator('.game', { hasText: 'Stellar Blade' }).locator('.srow[data-usb="1"]').getByRole('button', { name: 'IMPORT' }).click();
  await expect(page.locator('#dMeta')).toContainText('usb1');
  await page.locator('#dUsers button', { hasText: 'heyde' }).click();
  await page.click('#dGo');
  await expect(page.locator('#veil')).toBeHidden({ timeout: 15000 });
  expect(fs.readFileSync(home('10000000/savedata_prospero/PPSA08338/sdimg_STELLAR0000')).toString('latin1')).toContain('only on the second card');

  // delete the usb1 copy only
  const copy = page.locator('.game', { hasText: 'Stellar Blade' }).locator('.srow[data-usb="1"]');
  await copy.locator('.btn.danger').click();
  await copy.locator('.btn.danger').click();
  await expect(page.locator('.game', { hasText: 'Stellar Blade' }).locator('.srow[data-usb="1"]')).toHaveCount(0);
  expect(fs.existsSync(cardOn(1, rel))).toBe(false);
  expect(fs.existsSync(card(rel))).toBe(true);
});

test('a card can be named, and keeps the name when it is plugged in again', async ({ page }) => {
  await startSim();
  await synced(7);
  await page.goto(base);
  page.once('dialog', d => d.accept('  Travel card '));
  await page.locator('.slot[data-usb="0"] .ren').click();
  await expect(page.locator('.slot[data-usb="0"] b')).toHaveText('Travel card');
  await expect(page.locator('#cardpill')).toContainText('Travel card');
  expect(fs.readFileSync(card('label.txt'), 'utf8')).toBe('Travel card');
  await post('/sim/usb?n=0&on=0');
  await expect(page.locator('#cardpill')).toContainText('no USB drive', { timeout: 15000 });
  await post('/sim/usb?n=0&on=1');
  await expect(page.locator('.slot[data-usb="0"] b')).toHaveText('Travel card', { timeout: 15000 });
  // the name is text, whatever it contains
  page.once('dialog', d => d.accept('<b>x</b>'));
  await page.locator('.slot[data-usb="0"] .ren').click();
  await expect(page.locator('.slot[data-usb="0"] b').first()).toHaveText('<b>x</b>');
});

test('"every drive" in the settings turns a new drive into a card by itself', async ({ page }) => {
  await startSim();
  await synced(7);
  await page.goto(base);
  await page.click('#set summary');
  await page.check('#cAll');
  await page.click('#saveSet');
  await post('/sim/usb?n=2&on=1');
  await expect(page.locator('.slot[data-usb="2"]')).toContainText('7 saves', { timeout: 30000 });
  expect(fs.existsSync(cardOn(2, '10000000/PPSA02530/sdimg_RETURNAL0000'))).toBe(true);
});

// What an icon canvas currently shows: how many pixels are painted, and a checksum of them.
const iconState = (page, usb) => page.evaluate(u => {
  const cv = document.querySelector(`.slot[data-usb="${u}"] canvas.mc3d`);
  if (!cv) return null;
  const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
  let painted = 0, sum = 0;
  for (let i = 0; i < d.length; i += 4) { if (d[i + 3] > 40) painted++; sum = (sum * 31 + d[i] + d[i + 1] * 3 + d[i + 3] * 7) >>> 0; }
  return { painted, sum, area: cv.width * cv.height, dim: cv.classList.contains('dim') };
}, usb);

test('every memory card tile has a turning 3D card for an icon', async ({ page }) => {
  await startSim();
  await synced(7);
  await post('/sim/usb?n=1&on=1');
  await post('/api/mc/card_init?usb=1');
  await cardsInUse(2);
  await post('/sim/usb?n=2&on=1'); // a third drive that is not a card
  await page.goto(base);
  await page.waitForFunction(() => window.mcIcons3d === true);
  await expect(page.locator('.slot canvas.mc3d')).toHaveCount(4); // all cards, usb0, usb1, and the idle drive
  for (const usb of ['all', 0, 1]) {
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
  // tiles are rebuilt on every status poll; the icons must survive that instead of restarting
  await page.evaluate(() => { document.querySelector('.slot[data-usb="1"] canvas.mc3d').dataset.kept = 'yes'; });
  await page.waitForTimeout(5000);
  await expect(page.locator('.slot[data-usb="1"] canvas.mc3d')).toHaveAttribute('data-kept', 'yes');
  expect(await page.evaluate(() => window.mcIcons.size)).toBe(4);
  // the card's name is written on its label
  page.once('dialog', d => d.accept('Travel card'));
  await page.locator('.slot[data-usb="1"] .ren').click();
  await expect.poll(() => page.evaluate(() => window.mcIcons.get(1).text)).toBe('Travel card');
  // pulling a drive drops its icon
  await post('/sim/usb?n=2&on=0');
  await expect(page.locator('.slot canvas.mc3d')).toHaveCount(3, { timeout: 15000 });
  expect(await page.evaluate(() => window.mcIcons.has(2))).toBe(false);
  if (SHOTS) {
    await page.evaluate(() => { [['all', -0.5], [0, -0.45], [1, 0.4]].forEach(([k, a]) => { const e = window.mcIcons.get(k); e.angle = a; e.dirty = true; }); });
    await page.waitForTimeout(400);
    await shot(page, 'icons-3d.png');
    await page.locator('#slots').screenshot({ path: path.join(SHOTS, 'icons-3d-tiles.png') });
  }
});

test('with reduced motion the card icons stand still', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await startSim();
  await synced(7);
  await page.goto(base);
  await page.waitForFunction(() => window.mcIcons3d === true);
  await expect.poll(async () => (await iconState(page, 0)).painted, { timeout: 10000 }).toBeGreaterThan(300);
  const a = await iconState(page, 0);
  await page.waitForTimeout(700);
  expect((await iconState(page, 0)).sum).toBe(a.sum);
});

test('without three.js the tiles fall back to a flat card and the page still works', async ({ page }) => {
  await page.route('**/three.module.min.js*', route => route.abort());
  await startSim();
  await synced(7);
  await page.goto(base);
  await expect(page.locator('.game')).toHaveCount(5);
  expect(await page.evaluate(() => window.mcIcons3d)).toBeUndefined();
  const flat = await iconState(page, 0);
  expect(flat.painted).toBeGreaterThan(300);
  await page.waitForTimeout(500);
  expect((await iconState(page, 0)).sum).toBe(flat.sum);
  await expect(page.locator('#sCard')).toHaveText('7');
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
  await startSim();
  await synced(7);
  await post('/sim/usb?n=1&on=1');
  await post('/api/mc/card_init?usb=1');
  await cardsInUse(2);
  await post('/sim/usb?n=2&on=1'); // a drive that is not a card
  await page.goto(base);
  await page.waitForFunction(() => window.mcSprites && window.mcSprites.ready);
  expect(await page.evaluate(() => window.mcIcons3d)).toBeUndefined();
  expect(urls.some(u => u.includes('three.module'))).toBe(false); // three.js is not even fetched
  await expect(page.locator('.slot canvas.mc3d')).toHaveCount(4);
  for (const usb of ['all', 0, 1, 2]) {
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
  await page.locator('.slot[data-usb="1"] .ren').click();
  await expect.poll(() => page.evaluate(() => window.mcIcons.get(1).text)).toBe('Travel card');
  await page.waitForTimeout(300);
  const named = await iconState(page, 1);
  expect(named.sum).not.toBe(plain.sum);
  await shot(page, 'icons-sprites.png');
  if (SHOTS) await page.locator('#slots').screenshot({ path: path.join(SHOTS, 'icons-sprites-tiles.png') });
});

test('without WebGL and with reduced motion the cards stand still', async ({ page }) => {
  await noWebGL(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await startSim();
  await synced(7);
  await page.goto(base);
  await page.waitForFunction(() => window.mcSprites && window.mcSprites.ready);
  await expect.poll(async () => (await iconState(page, 0)).painted, { timeout: 10000 }).toBeGreaterThan(300);
  const a = await iconState(page, 0);
  await page.waitForTimeout(700);
  expect((await iconState(page, 0)).sum).toBe(a.sum);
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

test('the page stays light: nothing from outside the console, no blur, no CSS animation but the status dot', async ({ page }) => {
  const urls = [];
  page.on('request', r => urls.push(r.url()));
  await startSim();
  await synced(7);
  await page.goto(base);
  await expect(page.locator('.game')).toHaveCount(5);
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
  expect(css.anims).toEqual(['pulse']); // the "watching" dot, opacity only
});

test('phone layout', async ({ page }) => {
  await startSim();
  await synced(7);
  await post('/sim/usb?n=1&on=1');
  await post('/api/mc/card_init?usb=1');
  await cardsInUse(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base);
  await expect(page.locator('.game')).toHaveCount(5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await shot(page, 'card-phone.png');
});
