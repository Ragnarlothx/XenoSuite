// Run with Node, Playwright and Edge. All data and native messages are simulated.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
  const browser = await chromium.launch({ channel: 'msedge' });
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 840 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await page.addInitScript(() => {
      const hw = [['cpu', 'Desktop CPU', 'Cpu'], ['board', 'Mainboard', 'Motherboard'],
        ['chip', 'Super I/O', 'SuperIO', 'board'], ['ec', 'EC', 'EmbeddedController', 'chip'],
        ['gpu0', 'Graphics A', 'GpuNvidia'], ['gpu1', 'Graphics B', 'GpuAmd'], ['psu', 'Power supply', 'Psu']];
      const values = [
        ['cpu', 'Temperature', 'CPU Package', 55], ['cpu', 'Voltage', 'Core #1 VID', 1.225],
        ['cpu', 'Voltage', 'CPU Core (SVI2 TFN)', 1.1], ['cpu', 'Voltage', 'SoC', 1.05],
        ['chip', 'Voltage', 'DRAM', 1.35], ['chip', 'Voltage', '+12V', 12.1], ['chip', 'Voltage', 'VBAT', 3.2],
        ['ec', 'Voltage', 'VIN #3', null], ['chip', 'Fan', 'CPU Fan', 870],
        ['gpu0', 'Voltage', 'GPU Core', 0.85], ['gpu1', 'Voltage', 'GPU Memory', 1.25],
        ['psu', 'Voltage', '+5V', 5.02], ['psu', 'Power', 'Total Output', 197]
      ];
      window.calls = [];
      window.release = { current: '1.3.0', latest: '1.2.0', newer: false };
      window.emit = data => window.receiver({ data });
      window.sample = (mode = 'values', n = 0) => {
        const sensors = values.map(([owner, t, name], i) => ['s' + i, owner, t, name, i]);
        const v = values.flatMap(([, , , val], i) => val == null ? [null, null, null] :
          [val + (i === 2 ? n : 0), val * 0.98, val * 1.05]);
        const x = { m: 1, v };
        if (mode === 'full') x.meta = { hw, s: sensors };
        if (mode === 'remove') {
          x.m = 2;
          x.meta = { hw: [hw[0]], s: sensors.slice(0, 2) };
          x.v = v.slice(0, 6);
        }
        if (mode === 'large') {
          x.m = 3;
          x.meta = { hw: [hw[0]], s: Array.from({ length: 500 }, (_, i) => ['a' + i, 'cpu', 'Load', 'Core ' + i, i]) };
          x.v = x.meta.s.flatMap((s, i) => [i % 100, 0, 100]);
        }
        emit({ evt: 'tick', data: { t: Date.now(), up: 12000, cpu: { cores: [10, 20], total: 15, kernel: 5 },
          mem: { total: 16 * 2 ** 30, used: 4 * 2 ** 30, commit: 3 * 2 ** 30, procs: 12, threads: 52, handles: 290 },
          net: [], drives: [], procs: [], cost: 3, hw: mode === 'offline' ? null : x } });
      };
      window.chrome.webview = {
        addEventListener(type, callback) { window.receiver = callback; },
        postMessage({ id, method, args }) {
          window.calls.push({ method, args });
          if (method === 'updateApply') { window.applyId = id; return; }
          if (method === 'ready') setTimeout(() => {
            emit({ evt: 'status', data: { stage: 'ready', lhm: true, machine: 'DEMO' } });
            sample('full');
          }, 10);
          const result = method === 'ready' ? { admin: true, cores: 2, version: '1.3.0' } :
            method === 'loadSettings' ? JSON.stringify({ startView: 'sensors' }) :
            method === 'updateCheck' ? window.release : true;
          queueMicrotask(() => emit({ id, result, error: result === 'offline' ? 'Could not reach GitHub' : null }));
        }
      };
    });
    const root = process.env.XENOSUITE_TEST_ROOT || path.resolve(__dirname, '..');
    await page.goto(pathToFileURL(path.join(root, 'web/mon/index.html')).href);
    const $ = selector => page.locator(selector);
    const wait = text => page.waitForFunction(t => document.body.innerText.includes(t), text);
    await wait('1.100 V');
    await page.waitForSelector('#boot', { state: 'detached' });
    assert.deepEqual(await page.evaluate(() => {
      const results = [250, 1000, 5000].map(ms => {
        S.interval = ms; cpuWindow.length = 0;
        let avg;
        for (let i = 0; i <= 10000; i += ms) avg = cpuAverage10s(i, i <= 5000 ? 20 : 80);
        return [avg, cpuAverage10s(30000, 20)];
      });
      S.interval = 1000;
      return results;
    }), [[50, null], [50, null], [50, null]]);
    assert.equal(await $('.se-hw').count(), 5);
    assert.equal(await $('#se-table [data-id]').count(), 13);
    assert.equal(await page.evaluate(() => D.cpuVolt), 1.1);
    assert.match(await $('[data-id="s7"]').textContent(), /Unassigned input.*Super I\/O.*EC/);
    assert.equal(await $('[data-id="s7"] .v').textContent(), '—');
    assert.match(await $('.se-section').first().textContent(), /Voltages/);
    await page.evaluate(() => { window.firstRow = $('[data-id="s2"]'); sample('values', 0.2); });
    assert(await page.evaluate(() => window.firstRow === $('[data-id="s2"]')));
    assert.equal(await $('[data-id="s2"] .avg').textContent(), '1.200 V');
    await $('#se-volts').click();
    await wait('10 of 13');
    await page.evaluate(() => { for (let i = 0; i < 110; i++) sample('values', Math.sin(i / 5) * .04); });
    await page.waitForFunction(() => document.querySelectorAll('#se-table .v:not(:empty)').length === 10);
    if (process.env.XENOSUITE_SHOTS) await page.screenshot({ path: path.join(process.env.XENOSUITE_SHOTS, 'voltages.png') });
    await $('.se-section button').first().click();
    assert.equal(await $('[data-id="s2"]').isVisible(), false);
    await $('#se-fold').click();
    assert.equal(await $('#se-table [data-id]:visible').count(), 0);
    await $('#se-fold').click();
    await $('[data-id="s2"] .star').click();
    assert.equal(await $('#se-pinned canvas').count(), 1);
    await $('#se-filter').fill('mainboard');
    await wait('4 of 13');
    await $('#se-filter').fill('requested voltage');
    await wait('1 of 13');
    await $('#se-filter').fill('no-match');
    await wait('No matching sensors');
    await $('#se-all').click();
    await wait('13 of 13');
    await $('[data-unpin]').click();
    assert.equal(await $('#se-pinned canvas').count(), 0);
    await page.evaluate(() => sample('offline'));
    await wait('Waiting for hardware');
    await page.evaluate(() => sample());
    await wait('1.100 V');
    await page.evaluate(() => sample('remove'));
    assert.equal(await $('.se-hw').count(), 1);
    assert.equal(await page.evaluate(() => D.cpuVolt), null);
    assert.equal(await page.evaluate(() => St.hw.size), 1);
    assert.equal(await page.evaluate(() => H.sens.size), 2);
    await page.evaluate(() => sample('large'));
    await wait('500 of 500');
    await page.waitForFunction(() => document.querySelectorAll('#se-table .v:not(:empty)').length > 0);
    const painted = await $('#se-table .v:not(:empty)').count();
    assert(painted < 80, 'Only visible readings and overscan should be painted');
    console.log('Sensor grouping, filtering, pins, averages, removal and resume passed. Painted ' + painted + '/500 rows.');
    await page.evaluate(() => sample('full'));
    await page.setViewportSize({ width: 900, height: 560 });
    await page.evaluate(() => setTheme('light'));
    await wait('1.100 V');
    assert(await $('#view-sensors .vbody').evaluate(el => el.scrollWidth <= el.clientWidth));
    assert(await $('#statusbar').evaluate(el => el.scrollWidth <= el.clientWidth));
    if (process.env.XENOSUITE_SHOTS) await page.screenshot({ path: path.join(process.env.XENOSUITE_SHOTS, 'small.png') });
    await $('[data-view="settings"]').click();
    await $('#up-check').click();
    await wait('ahead of the public release');
    assert(!(await $('#up-apply').isVisible()));
    await page.evaluate(() => { release.latest = '1.3.0'; });
    await $('#up-check').click();
    await wait('up to date');
    await page.evaluate(() => { release = 'offline'; });
    await $('#up-check').click();
    await wait('Could not reach GitHub');
    await page.evaluate(() => {
      release = { newer: true, current: '1.3.0', latest: '1.4.0', size: 65000000, notes: '<b>Upgrade</b>',
        digest: 'test-only', canInstall: false, why: 'No checksum' };
    });
    await $('#up-check').click();
    await wait('No checksum');
    assert(!(await $('#up-apply').isVisible()));
    await page.evaluate(() => { release.canInstall = true; });
    await $('#up-check').click();
    await wait('Update now');
    assert.equal(await $('#up-notes b').count(), 0);
    if (process.env.XENOSUITE_SHOTS) await page.screenshot({ path: path.join(process.env.XENOSUITE_SHOTS, 'settings.png') });
    await $('#up-apply').click();
    await $('#m-buttons button').first().click();
    assert.equal(await page.evaluate(() => window.applyId), undefined);
    await $('#up-apply').click();
    await $('#m-buttons button').last().click();
    await page.evaluate(() => emit({ evt: 'updateProgress', data: { pct: 65 } }));
    await wait('65%');
    await $('[data-view="sensors"]').click();
    await $('[data-view="settings"]').click();
    assert(await $('#up-check').isDisabled());
    assert.equal(await $('#up-progress').evaluate(el => el.value), 65);
    assert.deepEqual(await page.evaluate(() => calls.find(c => c.method === 'updateApply').args), { version: '1.4.0', digest: 'test-only' });
    await page.evaluate(() => emit({ id: applyId, result: { ok: false, error: 'Digest changed' } }));
    await wait('Digest changed');
    await $('#up-check').click();
    await $('#up-apply').click();
    await $('#m-buttons button').last().click();
    await page.evaluate(() => emit({ id: applyId, result: { ok: true } }));
    await wait('restarting');
    assert.deepEqual(errors, []);
    console.log('Update states, release notes, confirmation, progress, errors, retry and restart passed.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
