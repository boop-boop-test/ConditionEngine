// Regenerates docs/images/grudge/*.png for docs/tutorial-grudge.md from the editor's browser mock.
// Serve ui/editor at http://127.0.0.1:5288 (python -m http.server 5288 --bind 127.0.0.1 in ui/editor), then:
//   node ui/mock/tutorial-shots.mjs docs/images/grudge

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const OUT = process.argv[2];
const URL = 'http://127.0.0.1:5288/index.html';
const PORT = 9333;
const W = 1400, H = 1000, SCALE = 1.5;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const profile = join(process.env.TEMP, 'ce-shots-profile-' + Date.now());
mkdirSync(OUT, { recursive: true });
rmSync(profile, { recursive: true, force: true });

const edge = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  `--window-size=${W},${H}`, '--hide-scrollbars', '--force-color-profile=srgb', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let targets;
for (let i = 0; i < 50; ++i) {
  try { targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); if (targets.some((t) => t.type === 'page')) break; } catch {}
  await sleep(200);
}
const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0; const waiting = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } });
const cdp = (method, params = {}) => new Promise((res, rej) => { const i = ++id; waiting.set(i, (m) => m.error ? rej(new Error(method + ': ' + m.error.message)) : res(m.result)); ws.send(JSON.stringify({ id: i, method, params })); });
const js = async (expr) => {
  const r = await cdp('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('page: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
};

await cdp('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: SCALE, mobile: false });
await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
await cdp('Network.setCacheDisabled', { cacheDisabled: true });
await cdp('Page.enable');
await cdp('Page.navigate', { url: URL });
await sleep(1500);
await js(`await document.fonts.ready;`);

// A clip around the elements that a selector function returns (in page JS), with padding
async function shot(name, rectExpr, pad = 10) {
  let clip;
  if (rectExpr) {
    const r = await js(`const els = [].concat((${rectExpr})()).filter((e) => e && e.getBoundingClientRect().width > 0); if (!els.length) throw new Error('nothing for ${name}');
      let x1 = 1e9, y1 = 1e9, x2 = -1e9, y2 = -1e9;
      for (const e of els) { const b = e.getBoundingClientRect(); x1 = Math.min(x1, b.left); y1 = Math.min(y1, b.top); x2 = Math.max(x2, b.right); y2 = Math.max(y2, b.bottom); }
      return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };`);
    clip = { x: Math.max(0, r.x - pad), y: Math.max(0, r.y - pad), width: Math.min(W, r.w + 2 * pad), height: Math.min(H, r.h + 2 * pad), scale: 1 };
  }
  const res = await cdp('Page.captureScreenshot', clip ? { format: 'png', clip } : { format: 'png' });
  writeFileSync(join(OUT, name + '.png'), Buffer.from(res.data, 'base64'));
  console.log('saved', name);
}
// Scroll an element to near the top of #main
const scrollTo = (sel, offset = 70) => js(`const e = (${sel})(); const m = document.getElementById('main');
  m.scrollTop += e.getBoundingClientRect().top - ${offset}; await new Promise(r => setTimeout(r, 250));`);
const click = (sel) => js(`(${sel})().click(); await new Promise(r => setTimeout(r, 350));`);
const ruleN = (n) => `() => document.querySelectorAll('#rules .rule')[${n - 1}]`;
const sectionWith = (title) => `() => [...document.querySelectorAll('#main .card')].find(c => { const h = c.querySelector('h3, summary, .sec-h'); return h && h.textContent.trim().startsWith(${JSON.stringify(title)}); }) || [...document.querySelectorAll('#main h3')].find(h => h.textContent.trim() === ${JSON.stringify(title)})?.closest('.card, section, div')`;

// 1. The start page with the starters
await shot('01-starters', `() => [document.getElementById('side'), ...document.querySelectorAll('#ideas .idea')].slice(0, 1).concat([...document.querySelectorAll('#ideas .idea')])`, 0);

// 2. The Grudge starter opened: head and rules
await click(`() => [...document.querySelectorAll('#ideas .idea')].find(e => /Grudge \\(SkyrimNet\\)/.test(e.textContent))`);
await shot('02-rules', `() => [document.querySelector('#main .ed-head') || document.getElementById('f-label').closest('div'), document.getElementById('add-rule')].concat([...document.querySelectorAll('#rules .rule')])`, 14);

// 3. Levels with names (the condition, the knowledge)
await scrollTo(`() => document.getElementById('add-condition')`);
await shot('03-level', `() => [document.getElementById('add-condition').closest('.sec-h'), document.getElementById('conditions')]`, 12);

// 4. The dial settings
await scrollTo(`() => [...document.querySelectorAll('#main h3')].find(h => h.textContent.trim() === 'The dial')`);
await shot('04-the-dial', `() => { const h = [...document.querySelectorAll('#main h3')].find(h => h.textContent.trim() === 'The dial'); return [h, document.getElementById('f-kind-seg').closest('.card')]; }`, 12);

// 5. Rule 1 open: the hit
await scrollTo(ruleN(1), 90);
await click(`() => document.querySelectorAll('#rules .rule')[0].querySelector('.rule-head')`);
await shot('05-rule-hit', ruleN(1), 8);

// 6. "+ Add an option" list on rule 1
await click(`() => [...document.querySelectorAll('#rules .rule')[0].querySelectorAll('button')].find(b => b.textContent.trim() === '+ Add an option')`);
await shot('06-add-option', `() => [document.querySelector('.pk-pop'), [...document.querySelectorAll('#rules .rule')[0].querySelectorAll('button')].find(b => b.textContent.trim() === '+ Add an option')]`, 10);
await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); window.CEPicker && window.CEPicker.closeList && window.CEPicker.closeList(); await new Promise(r => setTimeout(r, 200));`);
await click(`() => document.querySelectorAll('#rules .rule')[0].querySelector('.rule-head')`);

// 7. Rule 2 open: fades
await scrollTo(ruleN(2), 90);
await click(`() => document.querySelectorAll('#rules .rule')[1].querySelector('.rule-head')`);
await shot('07-rule-fade', ruleN(2), 8);
await click(`() => document.querySelectorAll('#rules .rule')[1].querySelector('.rule-head')`);

// 8. Rule 3 open: talking
await scrollTo(ruleN(3), 90);
await click(`() => document.querySelectorAll('#rules .rule')[2].querySelector('.rule-head')`);
await shot('08-rule-talk', ruleN(3), 8);
await click(`() => document.querySelectorAll('#rules .rule')[2].querySelector('.rule-head')`);

// 9. Rule 4 open: the AI action
await scrollTo(ruleN(4), 90);
await click(`() => document.querySelectorAll('#rules .rule')[3].querySelector('.rule-head')`);
await shot('09-rule-forgive', ruleN(4), 8);
await click(`() => document.querySelectorAll('#rules .rule')[3].querySelector('.rule-head')`);

// 10. "+ Add a rule" list
await scrollTo(`() => document.getElementById('add-rule')`, 400);
await click(`() => document.getElementById('add-rule')`);
await shot('10-add-rule', `() => [document.querySelector('.pk-pop'), document.getElementById('add-rule')]`, 10);
await js(`window.CEPicker.closeList && window.CEPicker.closeList(); await new Promise(r => setTimeout(r, 200));`);

// 11. Saved: the live card, with an NPC at 80
await js(`document.getElementById('main').scrollTop = 0;`);
await click(`() => document.getElementById('save')`);
await sleep(1500);
const info = await js(`return [...document.querySelectorAll('#live-actors .who-chip')].map(c => c.textContent.trim());`);
console.log('who:', info);
await js(`const npc = [...document.querySelectorAll('#live-actors .who-chip')].find(c => /Orgnar/.test(c.textContent)); if (!npc) throw new Error('no Orgnar chip'); npc.click(); await new Promise(r => setTimeout(r, 400));`);
const tr = await js(`const b = document.getElementById('live-track').getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height };`);
const tx = tr.x + tr.w * 0.8, ty = tr.y + tr.h / 2;
for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
  await cdp('Input.dispatchMouseEvent', { type, x: tx, y: ty, button: 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0 });
}
await sleep(2500);
await sleep(2500);
await shot('11-live', `() => [document.getElementById('live')]`, 4);

// 12. In SkyrimNet: the check
await js(`document.getElementById('sn-sec').scrollIntoView({ block: 'center' }); await new Promise(r => setTimeout(r, 250));`);
await click(`() => document.getElementById('sn-check')`);
await sleep(1200);
await shot('12-skyrimnet', `() => [document.getElementById('sn-sec')]`, 10);

ws.close();
edge.kill(); spawn('taskkill', ['/F', '/T', '/PID', String(edge.pid)], { stdio: 'ignore' });
await sleep(500);
process.exit(0);
