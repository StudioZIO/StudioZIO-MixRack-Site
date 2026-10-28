import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/countdown.js', import.meta.url), 'utf8');
const epoch = Date.parse('2026-09-29T08:00:00Z');
const released = { released: true, url: 'https://example.test/package', serverTime: new Date(epoch).toISOString() };
const waiting = { released: false, launchAt: null, serverTime: new Date(epoch).toISOString() };
const response = (body) => ({ ok: true, json: async () => body });
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

function fixture({ replies = [], missingGate = false } = {}) {
  let now = epoch;
  let id = 0;
  const timers = new Map();
  const calls = [];
  const element = () => ({
    textContent: '', attributes: new Map(),
    setAttribute(k, v) { this.attributes.set(k, v); },
    removeAttribute(k) { this.attributes.delete(k); if (k === 'href') delete this.href; }
  });
  const clock = element(), note = element(), link = element(), status = element();
  const gate = element();
  gate.querySelector = (selector) => ({ '[data-countdown]': clock, '[data-launch-note]': note, '[data-release-link]': link, '.launch-status': status })[selector];
  const context = vm.createContext({
    document: { getElementById: () => missingGate ? null : gate },
    Date: class extends Date { static now() { return now; } },
    setInterval(fn, delay) { const key = ++id; timers.set(key, { fn, delay, next: now + delay }); return key; },
    clearInterval(key) { timers.delete(key); },
    fetch(url, options) {
      calls.push({ url, options });
      const reply = replies.shift();
      if (reply instanceof Error) return Promise.reject(reply);
      if (typeof reply === 'function') return reply();
      return Promise.resolve(reply ?? response(waiting));
    }
  });
  const run = () => vm.runInContext(source, context);
  async function advance(ms) {
    const end = now + ms;
    while (true) {
      const pending = [...timers].filter(([, t]) => t.next <= end).sort((a, b) => a[1].next - b[1].next)[0];
      if (!pending) break;
      const [, timer] = pending;
      now = timer.next;
      timer.next += timer.delay;
      timer.fn();
      await flush();
    }
    now = end;
    await flush();
  }
  run();
  return { run, advance, calls, timers, gate, clock, note, link, status };
}

test('already released: one request, active download and no timers after five minutes', async () => {
  const f = fixture({ replies: [response(released)] });
  await flush();
  assert.equal(f.gate.attributes.get('data-state'), 'released');
  assert.equal(f.link.href, released.url);
  assert.equal(f.link.attributes.has('aria-disabled'), false);
  assert.equal(f.link.attributes.get('data-event'), 'download_click');
  assert.match(f.status.textContent, /link is now active/);
  assert.equal(f.timers.size, 0);
  await f.advance(300000);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, '/api/release/');
  assert.equal(f.calls[0].options.cache, 'no-store');
});

test('unreleased: keep disabled and recheck at 60 seconds', async () => {
  const f = fixture(); await flush();
  assert.equal(f.link.attributes.get('aria-disabled'), 'true');
  assert.equal(f.link.href, undefined);
  await f.advance(59999); assert.equal(f.calls.length, 1);
  await f.advance(1); assert.equal(f.calls.length, 2);
});

test('confirmed transition to released cancels all future work', async () => {
  const f = fixture({ replies: [response(waiting), response(released)] });
  await flush(); await f.advance(60000);
  assert.equal(f.link.href, released.url);
  assert.equal(f.timers.size, 0);
  await f.advance(300000); assert.equal(f.calls.length, 2);
});

test('counting ticks and checks the server at the corrected deadline', async () => {
  const f = fixture({ replies: [response({ released: false, launchAt: new Date(epoch + 62000).toISOString(), serverTime: new Date(epoch + 60000).toISOString() }), response(released)] });
  await flush(); assert.equal(f.clock.textContent, '0 minutes 2 seconds');
  await f.advance(1000); assert.equal(f.clock.textContent, '0 minutes 1 second');
  await f.advance(1000); assert.equal(f.link.href, released.url);
  assert.equal(f.calls.length, 2); assert.equal(f.timers.size, 0);
});

test('slow request cannot overlap minute polling or deadline checks', async () => {
  let resolve;
  const pending = new Promise((r) => { resolve = r; });
  const f = fixture({ replies: [() => pending] });
  await f.advance(180000); assert.equal(f.calls.length, 1);
  resolve(response(released)); await flush();
  assert.equal(f.timers.size, 0);
});

test('expired launch without server URL does not hammer endpoint every second', async () => {
  const f = fixture({ replies: [response({ ...waiting, launchAt: new Date(epoch - 1).toISOString() })] });
  await flush(); await f.advance(59000);
  assert.equal(f.calls.length, 1); assert.equal(f.link.href, undefined);
  await f.advance(1000); assert.equal(f.calls.length, 2);
});

test('network, HTTP and JSON failures leave link disabled and recover next minute', async () => {
  const f = fixture({ replies: [response(waiting), new Error('offline'), { ok: false }, { ok: true, json: async () => { throw new Error('invalid JSON'); } }, response(released)] });
  await flush();
  for (let i = 0; i < 3; i++) {
    await f.advance(60000);
    assert.equal(f.link.href, undefined);
    assert.equal(f.link.attributes.get('aria-disabled'), 'true');
  }
  await f.advance(60000); assert.equal(f.link.href, released.url);
  assert.equal(f.calls.length, 5); assert.equal(f.timers.size, 0);
});

test('released without URL never unlocks or stops retrying', async () => {
  const f = fixture({ replies: [response({ released: true })] });
  await flush(); assert.equal(f.link.href, undefined);
  await f.advance(60000); assert.equal(f.calls.length, 2);
});

test('duplicate script initialization creates no duplicate requests or timers', async () => {
  const f = fixture({ replies: [response(waiting), response(released)] });
  f.run(); await flush(); assert.equal(f.calls.length, 1); assert.equal(f.timers.size, 1);
  await f.advance(60000); f.run(); await flush();
  assert.equal(f.calls.length, 2); assert.equal(f.timers.size, 0);
});

test('no release gate means no requests or timers', () => {
  const f = fixture({ missingGate: true });
  assert.equal(f.calls.length, 0); assert.equal(f.timers.size, 0);
});

test('minute poll and launch deadline share one pending request', async () => {
  let resolve;
  const pending = new Promise((r) => { resolve = r; });
  const f = fixture({ replies: [response({ ...waiting, launchAt: new Date(epoch + 60000).toISOString() }), () => pending] });
  await flush(); await f.advance(60000);
  assert.equal(f.calls.length, 2);
  await f.advance(60000); assert.equal(f.calls.length, 2);
  resolve(response(released)); await flush();
  assert.equal(f.link.href, released.url); assert.equal(f.timers.size, 0);
});
