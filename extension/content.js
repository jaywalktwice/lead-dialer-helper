(() => {
  'use strict';

  // ---------- settings ----------
  let countdown = 3; // seconds, changed in the panel (1 to 30)
  const MAX_CALLS_24H = 3; // per lead, counting calls made with this helper
  // A missed call moves a lead exactly one step. Leads in any other status are not called.
  const NEXT_STATUS = {
    'NEW': '1ST CONTACT ATTEMPT',
    'RECYCLED': '1ST CONTACT ATTEMPT', // how new leads arrive
    '1ST CONTACT ATTEMPT': '2ND CONTACT ATTEMPT',
    '2ND CONTACT ATTEMPT': '3RD CONTACT ATTEMPT',
  };
  // Notes that might mean "don't call me". The helper stops and asks.
  const OPT_OUT = /no thank|not interested|\bstop\b|(do not|don'?t|dont|never) (call|contact|text)|\bdnc\b|unsubscribe|remove|take (me|him|her|them)\b|off (the |your |my |our )?list|wrong (number|person)|lawyer|attorney|\bsue\b/i;

  // ---------- state ----------
  let queue = null;     // [{id, name}]
  let pos = 0;          // next queue index to dial
  let cur = null;       // {id, name, target}: dialed, not yet marked
  let unsure = null;    // dialed, but the live call screen was not recognised
  let flagged = null;   // lead waiting for "call anyway" or "skip"
  let busy = false;
  let stopped = false;
  let marked = 0;

  class Halt extends Error {}
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const checkStop = () => { if (stopped) throw new Halt('Paused.'); };
  async function until(fn, ms) {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(100);
    }
  }

  // ---------- leads table ----------
  const rows = () => [...document.querySelectorAll('[role=row][data-id]')];
  const rowById = (id) => rows().find((r) => r.dataset.id === id);
  const scroller = () => document.querySelector('.MuiDataGrid-virtualScroller');
  const statusInput = (r) => r.querySelector('[data-field=status] input');

  function readRow(r) {
    const nameCell = r.querySelector('[data-field=name]');
    const link = nameCell && [...nameCell.querySelectorAll('a')].find((a) => a.textContent.trim());
    const note = r.querySelector('[data-field=generalNote]');
    const input = statusInput(r);
    return {
      id: r.dataset.id,
      name: link ? link.textContent.trim() : '',
      status: input ? input.value.trim() : '',
      note: note ? note.textContent.trim() : null, // null means the column is not visible
    };
  }

  // The table only renders the rows near the screen, so walk down it.
  async function walk(visit) {
    const s = scroller();
    if (!s) throw new Halt('I cannot find the leads table on this page.');
    s.scrollTop = 0;
    await sleep(250);
    for (;;) {
      for (const r of rows()) if (visit(r)) return true;
      if (s.scrollTop + s.clientHeight >= s.scrollHeight - 2) return false;
      const before = s.scrollTop;
      s.scrollTop = before + Math.max(100, s.clientHeight * 0.7);
      await sleep(250);
      if (s.scrollTop === before) return false;
    }
  }
  async function findRow(id) {
    if (!rowById(id)) await walk((r) => r.dataset.id === id);
    const r = rowById(id);
    if (r) { r.scrollIntoView({ block: 'nearest' }); await sleep(150); }
    return rowById(id) || null;
  }

  // ---------- recent calls (lead IDs and times only, no driver details) ----------
  // A rolling 24 hours, because a shift can run past midnight.
  async function recentCalls() {
    const { calls = {} } = await chrome.storage.local.get('calls');
    const since = Date.now() - 24 * 60 * 60 * 1000;
    const kept = {};
    for (const [id, times] of Object.entries(calls)) {
      const t = times.filter((x) => x > since);
      if (t.length) kept[id] = t;
    }
    return kept;
  }
  async function rememberCall(id) {
    const calls = await recentCalls();
    (calls[id] = calls[id] || []).push(Date.now());
    await chrome.storage.local.set({ calls });
  }

  // ---------- phone pop-up ----------
  const onScreen = (el) => {
    const b = el.getBoundingClientRect();
    return b.width > 0 && b.height > 0 && b.right > 0 && b.left > -1000;
  };
  // Any phone window on screen. The live call screen may not have the tabs the idle one has.
  function popup() {
    return [...document.querySelectorAll('.react-draggable')].find(onScreen) || null;
  }
  // Button names and icons only. Long numbers are masked.
  function phoneDetails() {
    const boxes = [...document.querySelectorAll('.react-draggable')].filter(onScreen);
    return 'Phone windows: ' + boxes.length + boxes.map((p) => '\n' + [...p.querySelectorAll('button')].map((b) =>
      '[' + [label(b), ...[...b.querySelectorAll('svg')].map((s) => s.dataset.testid), b.disabled && 'disabled',
        getComputedStyle(b).backgroundColor].filter(Boolean).join(' / ').replace(/\s+/g, ' ') + ']').join(' ')
      + ' frames:' + p.querySelectorAll('iframe').length).join('').replace(/\+?\d[\d\s().-]{5,}\d(?![^(]*\))/g, '#');
  }
  const callButton = (p) => p && p.querySelector('button[title="Call"]');
  const isIdle = (p) => { const b = callButton(p); return !!b && !b.disabled; };
  const label = (b) => [b.title, b.getAttribute('aria-label'), b.textContent.trim()].filter(Boolean).join(' ');
  const hangUpButton = (p) => p && [...p.querySelectorAll('button')].find((b) =>
    b.querySelector('[data-testid^=CallEnd]') || /hang\s*up|end call|^end$/i.test(label(b)));

  async function hangUp() {
    const p = popup();
    if (!p || isIdle(p)) return;
    const b = hangUpButton(p);
    if (!b) {
      const seen = [...p.querySelectorAll('button')].map(label).filter((t) => t && !/^[\d*#]/.test(t)).join(', ');
      throw new Halt('I cannot find the hang up button. Hang up yourself, then press F8 again. Buttons I see: ' + seen);
    }
    b.click();
    const ended = await until(() => { const q = popup(); return !q || isIdle(q); }, 10000);
    if (!ended) throw new Halt('The call may still be live. Hang up yourself, then press F8 again.');
  }
  async function closePopup() {
    const p = popup();
    if (!p) return;
    if (!isIdle(p)) throw new Halt('A call looks live, so I left the phone open.');
    p.querySelector('[data-testid=CloseIcon]').closest('button').click();
    if (!(await until(() => !popup(), 4000))) throw new Halt('The phone pop-up did not close. Close it, then press F8.');
  }

  // ---------- lead status ----------
  async function mark(lead) {
    if (!lead.target) return;
    const r = await findRow(lead.id);
    if (!r) throw new Halt(`I cannot find ${lead.name} in the list. Set the status yourself, then press F7 to move on.`);
    const input = statusInput(r);
    if (input.value.trim() === lead.target) return;
    if (input.getAttribute('aria-expanded') !== 'true') {
      r.querySelector('[data-field=status] .MuiAutocomplete-popupIndicator').click();
    }
    const option = await until(() => {
      const list = document.getElementById(input.getAttribute('aria-controls') || '');
      return list && [...list.querySelectorAll('[role=option]')].find((o) => o.textContent.trim() === lead.target);
    }, 4000);
    if (!option) throw new Halt(`I cannot find "${lead.target}" in the status list. Set it yourself, then press F7.`);
    option.click();
    await sleep(1200); // let Spotter save and re-sort
    const after = await findRow(lead.id);
    // A lead can leave the list after the change if the page is filtered by status.
    if (after && statusInput(after).value.trim() !== lead.target) {
      throw new Halt(`${lead.name} did not change to ${lead.target}. Check it, then press F8 to retry or F7 to move on.`);
    }
    marked++;
  }

  // ---------- dialing ----------
  async function buildQueue() {
    say('Reading your list...');
    const calls = await recentCalls();
    const seen = new Map();
    await walk((r) => { const l = readRow(r); if (!seen.has(l.id)) seen.set(l.id, l); });
    const all = [...seen.values()];
    queue = all.filter((l) => NEXT_STATUS[l.status] && (calls[l.id] || []).length < MAX_CALLS_24H).map(({ id, name }) => ({ id, name }));
    pos = 0; cur = null; flagged = null; marked = 0;
    scroller().scrollTop = 0;
    return all.length - queue.length;
  }

  async function dialNext(approvedId) {
    for (;;) {
      checkStop();
      const p = popup();
      if (p && !isIdle(p)) throw new Halt('A call looks live. Finish it first.');
      await closePopup();
      if (pos >= queue.length) { say(`List finished. ${marked} marked.`); return; }

      const lead = queue[pos];
      let r = await findRow(lead.id);
      if (!r) { pos++; continue; } // left the list since we started
      const now = readRow(r);
      if (!NEXT_STATUS[now.status]) { pos++; continue; } // someone changed it

      if (approvedId !== lead.id && (now.note === null || OPT_OUT.test(now.note))) {
        flagged = lead;
        say(now.note === null
          ? `${lead.name}: I cannot see the General Notes column, so check this lead before calling.`
          : `Check before calling ${lead.name}. Note says: "${now.note}"`, true);
        return;
      }

      for (let s = countdown; s > 0; s--) {
        say(`Calling ${lead.name} in ${s}... (F9 to stop)${now.note ? '\nNote: ' + now.note : ''}`);
        await sleep(1000);
        checkStop();
      }

      r = await findRow(lead.id);
      if (!r) throw new Halt(`${lead.name} left the list. Press F8 to move on.`);
      r.querySelector('[data-testid=LocalPhoneIcon]').closest('button').click();
      const ready = await until(() => { checkStop(); const q = popup(); return q && isIdle(q) && q; }, 20000);
      if (!ready) throw new Halt('The phone did not get ready. Nobody was called. Press F8 to retry.');
      await sleep(500);
      checkStop();
      if (!lead.name || !ready.textContent.trim().startsWith(lead.name)) {
        throw new Halt(`The phone is not showing ${lead.name}, so I did not call. Close it and press F8 to retry.`);
      }

      pos++;
      callButton(ready).click();
      await rememberCall(lead.id);
      const started = await until(() => { const q = popup(); return q && !isIdle(q); }, 10000);
      const dialed = { ...lead, target: NEXT_STATUS[now.status] };
      if (!started) {
        unsure = dialed;
        throw new Halt(`I cannot tell if the call to ${lead.name} is live. I will not dial again until you hang up and click "Call is over".`);
      }
      cur = dialed;
      say(`On call: ${lead.name}\nF8 = no answer, mark ${cur.target}, next lead`);
      return;
    }
  }

  // ---------- actions ----------
  async function run(fn) {
    if (busy) return;
    if (unsure) { say(`Hang up ${unsure.name} yourself, then click "Call is over".`, true); return; }
    busy = true; stopped = false; draw();
    try { await fn(); } catch (e) {
      say(e instanceof Halt ? e.message : 'Something went wrong, so I stopped: ' + e.message, true);
    } finally { busy = false; draw(); }
  }
  const start = () => run(async () => {
    const p = popup();
    if (p && !isIdle(p)) throw new Halt('A call looks live. Finish it first.');
    const left = await buildQueue();
    say(`${queue.length} to call, ${left} left out (other status, or called ${MAX_CALLS_24H} times in 24 hours).\nPress F8 to call the first one.`);
  });
  const noAnswer = () => run(async () => {
    if (!queue) throw new Halt('Press "Load list" first.');
    if (flagged) throw new Halt(`${flagged.name} needs a decision: "Call anyway" or "Skip".`);
    if (cur) {
      say(`No answer: ${cur.name}. Hanging up...`);
      await hangUp();
      await closePopup();
      say(`Marking ${cur.name} as ${cur.target}...`);
      await mark(cur);
      cur = null;
    }
    await dialNext();
  });
  // Talked to them, or set the status by hand: change nothing and move on.
  const nextOnly = () => run(async () => {
    if (!queue) throw new Halt('Press "Load list" first.');
    if (flagged) throw new Halt(`${flagged.name} needs a decision: "Call anyway" or "Skip".`);
    const p = popup();
    if (p && !isIdle(p)) throw new Halt('The call looks live. Hang up first, then press F7.');
    cur = null;
    await dialNext();
  });
  const callAnyway = () => run(async () => { const id = flagged.id; flagged = null; await dialNext(id); });
  const skip = () => run(async () => { flagged = null; pos++; await dialNext(); });
  function callOver() {
    if (busy || !unsure) return;
    cur = unsure; unsure = null;
    say(`${cur.name} is not marked yet.\nF8 = no answer, mark ${cur.target}, next lead\nF7 = leave the status alone, next lead`);
  }
  function copyDetails() {
    const text = phoneDetails();
    say('Phone details for a bug report:\n' + text);
    navigator.clipboard.writeText(text).then(() => say('Copied. Paste this into your bug report:\n' + text), () => {});
  }
  function pause() {
    stopped = true;
    if (!busy) say(cur ? `Paused. ${cur.name} is not marked yet.` : 'Paused.');
  }

  // ---------- panel ----------
  const host = document.createElement('div');
  host.id = 'lead-dialer-helper';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>
    .p{position:fixed;left:90px;bottom:16px;z-index:2147483000;width:330px;background:#15181c;color:#f2f4f6;
      border:1px solid #3a424b;border-radius:8px;padding:12px;font:13px/1.45 system-ui,sans-serif}
    .m{white-space:pre-wrap;overflow-wrap:anywhere;max-height:150px;overflow:auto;margin-bottom:10px}
    .m.w{color:#ffcf66}
    .b{display:flex;flex-wrap:wrap;gap:6px}
    button{font:inherit;color:inherit;background:#2a3138;border:1px solid #46505a;border-radius:6px;padding:5px 9px;cursor:pointer}
    button:disabled{opacity:.4;cursor:default} button.g{background:#1f6f3f}
    .c,.t{color:#9aa5b0;margin-top:8px} .t{display:block}
    input{font:inherit;color:#f2f4f6;background:#2a3138;border:1px solid #46505a;border-radius:6px;width:52px;padding:3px 6px} [hidden]{display:none}
  </style><div class="p"><div class="m" role="status"></div><div class="b">
    <button id="load">Load list</button><button id="na" class="g">No answer / call next (F8)</button>
    <button id="next">Next, don't mark (F7)</button><button id="pause">Stop (F9)</button>
    <button id="any">Call anyway</button><button id="skip">Skip</button>
    <button id="over" class="g">Call is over</button><button id="info">Copy phone details</button></div>
    <label class="t">Countdown before each call <input id="secs" type="number" min="1" max="30" step="1"> seconds</label><div class="c"></div></div>`;
  const $ = (s) => root.querySelector(s);
  function say(text, warn) { $('.m').textContent = text; $('.m').classList.toggle('w', !!warn); draw(); }
  function draw() {
    for (const id of ['load', 'na', 'next', 'any', 'skip']) $('#' + id).disabled = busy;
    $('#over').hidden = !unsure;
    $('#any').hidden = $('#skip').hidden = !flagged;
    $('.c').textContent = queue ? `${Math.min(pos, queue.length)} of ${queue.length} done, ${marked} marked` : '';
  }
  $('#load').onclick = start; $('#na').onclick = noAnswer; $('#next').onclick = nextOnly;
  $('#pause').onclick = pause; $('#any').onclick = callAnyway; $('#skip').onclick = skip;
  $('#over').onclick = callOver; $('#info').onclick = copyDetails;
  $('#secs').value = countdown;
  $('#secs').onchange = () => {
    const n = $('#secs').value === '' ? 3 : Math.round(Number($('#secs').value));
    countdown = Math.min(30, Math.max(1, n));
    $('#secs').value = countdown;
    chrome.storage.local.set({ countdown });
  };
  chrome.storage.local.get('countdown').then((v) => {
    if (v.countdown) { countdown = v.countdown; $('#secs').value = countdown; }
  });
  say('Set up your filters, then press "Load list".');

  const onLeads = () => location.pathname.replace(/\/$/, '').endsWith('/leads') || location.protocol === 'file:';
  window.addEventListener('keydown', (e) => {
    const act = { F7: nextOnly, F8: noAnswer, F9: pause }[e.key];
    if (!act || !e.isTrusted || e.repeat || !onLeads()) return;
    e.preventDefault(); e.stopPropagation();
    act();
  }, true);
  const place = () => {
    if (onLeads()) { if (!host.isConnected) document.body.append(host); }
    else { host.remove(); stopped = true; }
  };
  place();
  setInterval(place, 1000);
})();
