(() => {
  'use strict';

  // ---------- settings ----------
  let countdown = 3; // seconds, changed in the panel (1 to 30)
  const MAX_CALLS_24H = 3; // per lead, counting calls made with this helper
  const MAX_TEXTS_24H = 1; // per lead, so three calls a day do not become three texts
  const NOTE_TEXTED = "Na'txt";
  const NOTE_NO_TEXT = 'Na';
  const NOTE_STOP = 'Replied STOP, opted out of texts';
  const STOP_STATUS = 'NOT INTERESTED';
  const STARTER_TEMPLATES = [
    { name: 'Missed call', text: "Hey [Name], it's [Me] from [Company]. I just tried calling about a truck driving opportunity. Please let me know the best time to call you back. Reply STOP to opt out." },
    { name: 'Following up', text: "Hey [Name], it's [Me] from [Company]. I'm following up on driving opportunities with us. Are you still looking? If so, when is a good time to call? Reply STOP to opt out." },
    { name: 'Quick question', text: "Hey [Name], it's [Me] from [Company]. I have a quick question about the kind of driving work you're looking for. When is a good time to call you back? Reply STOP to opt out." },
  ];
  // A missed call moves a lead exactly one step. Leads in any other status are not called.
  const NEXT_STATUS = {
    'NEW': '1ST CONTACT ATTEMPT',
    'RECYCLED': '1ST CONTACT ATTEMPT', // how new leads arrive
    '1ST CONTACT ATTEMPT': '2ND CONTACT ATTEMPT',
    '2ND CONTACT ATTEMPT': '3RD CONTACT ATTEMPT',
  };
  // The tick boxes in the panel.
  const GROUPS = {
    fresh: { label: 'Recycled / New', statuses: ['RECYCLED', 'NEW'] },
    first: { label: '1st attempt', statuses: ['1ST CONTACT ATTEMPT'] },
    second: { label: '2nd attempt', statuses: ['2ND CONTACT ATTEMPT'] },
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
  let stops = 0;        // marked because they replied STOP
  let missing = 0;      // leads that left the list before their turn
  let groups = Object.keys(GROUPS); // which leads to call
  const wanted = (status) => !!NEXT_STATUS[status] && groups.some((g) => GROUPS[g].statuses.includes(status));
  let answered = false; // the "they answered" form is open for cur
  let statuses = [];    // every status Spotter offers, read from its own menu
  let choice = null;    // {options, pick}: waiting for an answer in the panel
  const ownNumbers = new Set(); // caller IDs RingCentral shows on its own screens
  let stopCheck = false; // before 1st and 2nd attempts, look for a STOP reply (adds a few seconds per lead)
  let last = { id: '', number: '' }; // last lead shown in the text window, to catch a window that did not switch
  let sms = { me: '', company: '', use: '', auto: false, templates: STARTER_TEMPLATES };

  class Halt extends Error {}
  class Retry extends Halt {} // safe to try the same step again without asking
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

  // Spotter reloads the list and redraws its windows on its own, so a step can fail and then work a moment later.
  // Every step skips what is already done, and nothing is sent, saved or dialed twice by trying again.
  async function step(fn) {
    for (let attempt = 1; ; attempt++) {
      try { return await fn(); } catch (e) {
        if (!e.final) note(e);
        if (e.final || (e instanceof Halt && !(e instanceof Retry))) throw e;
        if (attempt === (e.tries || 4)) { e.final = true; throw e; } // a step around this one must not start over
        await sleep(1500);
        checkStop();
      }
    }
  }
  // The last few problems, for bug reports. Names, quotes and numbers are taken out.
  const problems = [];
  function note(e) {
    let t = e.message;
    for (const l of [cur, unsure, flagged, ...(queue || [])]) if (l && l.name) t = t.split(l.name).join('[lead]');
    t = t.replace(/"[^"]*"/g, '"..."').replace(/\+?\d[\d\s().-]{5,}\d/g, '#');
    problems.push(new Date().toTimeString().slice(0, 8) + ' ' + t + (e instanceof Halt ? '' : ' ' + ((e.stack || '').match(/content\.js:\d+/) || [''])[0]));
    if (problems.length > 15) problems.shift();
  }
  // What it was doing and how long each part took, also for bug reports. No names.
  const trail = [];
  let since = 0; // when the current step began
  function doing(what) {
    const now = Date.now(), prev = trail[trail.length - 1];
    if (prev && since) prev.took = Math.round((now - since) / 100) / 10;
    since = what ? now : 0;
    if (!what) return;
    trail.push({ at: new Date().toTimeString().slice(0, 8), what: what + (document.hidden ? ' (Spotter was hidden)' : '') });
    if (trail.length > 30) trail.shift();
  }
  document.addEventListener('visibilitychange', () => { if (busy) doing(document.hidden ? 'Spotter went out of view' : 'Spotter came back into view'); });
  const tidy = (t) => t.replace(/\s+/g, ' ').trim();
  // Spotter can write the same name with different capitals in the list and in its windows.
  const plain = (t) => tidy(t).toLowerCase();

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
      name: link ? tidy(link.textContent) : '',
      status: input ? input.value.trim() : '',
      note: note ? note.textContent.trim() : null, // null means the column is not visible
    };
  }

  // The table only renders the rows near the screen, so walk down it.
  const spots = new Map(); // lead id -> where it was in the list, to go straight there
  async function walk(visit, needStatus) {
    const s = scroller();
    if (!s) throw new Retry('I cannot find the leads table on this page.');
    await until(() => rows().length, 8000); // empty while the list reloads
    s.scrollTop = 0;
    s.scrollLeft = 0; // columns off to the side are not on the page either
    await sleep(250);
    // Count the position here, because the page can scroll back by itself.
    for (let y = 0; ; y += Math.max(100, s.clientHeight * 0.7)) {
      checkStop();
      if (y) { s.scrollTop = y; await sleep(250); }
      if (needStatus) await until(() => rows().length && rows().every(statusInput), 5000); // let rows finish loading
      for (const r of rows()) { spots.set(r.dataset.id, s.scrollTop); if (visit(r)) return true; }
      if (y + s.clientHeight >= s.scrollHeight - 2) return false;
    }
  }
  async function findRow(id) {
    if (!rowById(id) && spots.has(id) && scroller()) {
      scroller().scrollTop = spots.get(id);
      await until(() => rowById(id), 500);
    }
    // Look twice before saying it is gone, because the list may be reloading.
    for (let look = 1; look <= 2 && !rowById(id); look++) {
      if (look === 2) await sleep(2000);
      await walk((r) => r.dataset.id === id);
    }
    const r = rowById(id);
    if (!r) return null;
    r.scrollIntoView({ block: 'nearest' });
    if (scroller()) scroller().scrollLeft = 0;
    await sleep(150);
    // A row can be there before its status box is, for example while the list refreshes.
    await until(() => { const x = rowById(id); return !x || statusInput(x); }, 8000);
    const ready = rowById(id);
    if (ready && !statusInput(ready)) throw new Retry('I cannot see the Lead Status column. Make sure it is showing, then press F8.');
    return ready || null;
  }
  function rowButton(r, icon, what) {
    const i = r.querySelector(`[data-testid=${icon}]`);
    const b = i && i.closest('button');
    if (!b) throw new Retry(`I cannot find the ${what} button on this lead. Wait a moment, then press F8.`);
    return b;
  }

  // ---------- recent calls (lead IDs and times only, no driver details) ----------
  // A rolling 24 hours, because a shift can run past midnight.
  async function recent(key) {
    const calls = (await chrome.storage.local.get(key))[key] || {};
    const since = Date.now() - 24 * 60 * 60 * 1000;
    const kept = {};
    for (const [id, times] of Object.entries(calls)) {
      const t = times.filter((x) => x > since);
      if (t.length) kept[id] = t;
    }
    return kept;
  }
  async function remember(key, id) {
    const calls = await recent(key);
    (calls[id] = calls[id] || []).push(Date.now());
    await chrome.storage.local.set({ [key]: calls });
  }

  // ---------- phone pop-up ----------
  const onScreen = (el) => {
    const b = el.getBoundingClientRect();
    return b.width > 0 && b.height > 0 && b.right > 0 && b.left > -1000;
  };
  // Any phone window on screen. The live call screen may not have the tabs the idle one has.
  // The text window holds the RingCentral frame, so prefer a window without it.
  const FRAME = 'iframe[src*="ringcentral-embeddable"]';
  function popup() {
    const open = [...document.querySelectorAll('.react-draggable')].filter(onScreen);
    return open.find((p) => !p.querySelector(FRAME)) || open[0] || null;
  }
  const textWindow = () => [...document.querySelectorAll('.react-draggable')].find((p) => onScreen(p) && p.querySelector(FRAME)) || null;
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
    // The call may end by itself, or the window may still be drawing its buttons.
    doing('hang up');
    await until(() => { const q = popup(); return !q || isIdle(q) || hangUpButton(q); }, 4000);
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
    if (!(await until(() => !popup(), 4000))) throw new Retry('The phone pop-up did not close. Close it, then press F8.');
  }

  // ---------- asking in the panel ----------
  // Resolves with the clicked option, or with whatever `watch` returns first.
  async function choose(text, options, watch) {
    let picked = null;
    choice = { options, pick: (o) => { picked = o; } };
    say(text, true);
    try {
      for (;;) {
        checkStop();
        if (picked) return picked;
        const w = watch && await watch();
        if (w) return w;
        await sleep(300);
      }
    } finally { choice = null; draw(); }
  }

  // ---------- texting ----------
  const TEST = location.protocol === 'file:';
  const VERSION = TEST ? 'test' : chrome.runtime.getManifest().version; // read once, so it is the version this page is running
  const RC = 'https://apps.ringcentral.com';
  let askId = 0;
  function ask(action, extra) {
    const frame = document.querySelector(FRAME);
    if (!frame) return Promise.resolve(null);
    const id = ++askId;
    return new Promise((resolve) => {
      const done = (v) => { clearTimeout(timer); window.removeEventListener('message', on); resolve(v); };
      const on = (e) => {
        if (e.source !== frame.contentWindow || (!TEST && e.origin !== RC)) return;
        if (e.data && e.data.ldh === 'answer' && e.data.id === id) done(e.data.result);
      };
      const timer = setTimeout(() => done(null), 2000);
      window.addEventListener('message', on);
      frame.contentWindow.postMessage({ ldh: 'ask', id, action, ...extra }, TEST ? '*' : RC);
    });
  }
  let checking = false; // the text window was opened for a STOP check, with no call going
  async function closeText() {
    const w = textWindow();
    if (!w) { checking = false; return; }
    // Once this lead's call has ended, the keypad screen is safe to close too.
    let safe = false;
    for (let i = 0; i < 6 && !safe; i++) {
      if (i) await sleep(500);
      const s = await ask('state');
      safe = !!s && !s.live && (s.composer || checking || !!(cur && cur.ended));
    }
    if (!safe) throw new Halt('The RingCentral window is open and I cannot tell if a call is live. Close it, then press F8.');
    w.querySelector('[data-testid=CloseIcon]').closest('button').click();
    if (!(await until(() => !textWindow(), 4000))) throw new Retry('The text window did not close. Close it, then press F8.');
    checking = false;
  }
  function firstName(full) {
    const n = full.trim().split(/\s+/)[0] || '';
    return n === n.toUpperCase() || n === n.toLowerCase() ? n.charAt(0).toUpperCase() + n.slice(1).toLowerCase() : n;
  }
  function fillTemplate(t, name) {
    const text = t.text.replace(/\[name\]/gi, () => firstName(name)).replace(/\[me\]/gi, () => sms.me.trim() || '[Me]')
      .replace(/\[company\]/gi, () => sms.company.trim() || '[Company]').trim();
    if (!text) throw new Halt('That template is empty. Edit it, then press F8.');
    if (/\[[^\]]*\]|_{2,}/.test(text)) throw new Halt('Your text still has a blank in it: "' + text + '"\nFill it in under "Text settings", then press F8.');
    return text;
  }
  const template = () => sms.templates.find((t) => t.name === sms.use);

  // After a call RingCentral jumps back to its keypad, which can push the text screen away. So open it again if needed.
  // The window also shows the previous lead's number for a moment, so wait for this lead's.
  async function openText(lead, text) {
    let s = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      doing('open the text');
      say(`Opening a text to ${lead.name}...${attempt > 1 ? ' (try ' + attempt + ')' : ''}`);
      await closeText();
      const idle = await ask('state');
      if (idle && !idle.composer) idle.numbers.forEach((n) => ownNumbers.add(n));
      const r = await findRow(lead.id);
      if (!r) throw new Halt(`I cannot find ${lead.name} in the list, so I did not text them. Press F7 to move on.`);
      rowButton(r, 'QuestionAnswerRoundedIcon', 'text').click();
      const find = () => {
        const m = s && s.composer && lead.last2
          ? s.numbers.filter((n) => n.endsWith(lead.last2) && !lead.from.includes(n) && !ownNumbers.has(n)) : [];
        return m.length === 1 ? m[0] : '';
      };
      const end = Date.now() + 7000;
      let number = '';
      while (Date.now() < end) {
        await sleep(500);
        checkStop();
        s = await ask('state', { text });
        if (find() && find() === number) break; // same answer twice in a row
        number = find();
      }
      if (!s || !s.composer) continue;
      const w = textWindow();
      if (!w || !plain(w.textContent).startsWith(plain(lead.name))) continue;
      return { s, number: find() };
    }
    throw new Halt((s ? 'RingCentral keeps showing another screen instead of the text to ' + lead.name + '.'
      : 'I cannot reach the RingCentral window. Refresh Spotter.') + ' Nothing was sent. Press F8 to retry.');
  }

  async function sendText(lead) {
    const t = template();
    if (!t || lead.noText || lead.texted === true || lead.texted === false) return;
    if (((await recent('texts'))[lead.id] || []).length >= MAX_TEXTS_24H) { lead.texted = false; return; }
    const text = fillTemplate(t, lead.name);
    const sent = async () => { lead.texted = true; await remember('texts', lead.id).catch(note); };

    if (lead.texted !== 'maybe') {
      const { s, number } = await openText(lead, text);
      const sure = !!number && (number !== last.number || last.id === lead.id);
      doing('fill and send the text');
      const filled = await ask('fill', { text });
      if (!filled || !filled.ok) throw new Retry('I could not fill in the message. Nothing was sent. Press F8 to retry.');
      await sleep(400);
      checkStop();
      const check = await ask('state', { text });
      if (check && check.optedOut) {
        await ask('fill', { text: '' });
        lead.texted = false;
        if (sure) { last = { id: lead.id, number }; lead.note = NOTE_STOP; lead.target = STOP_STATUS; }
        return closeText();
      }
      const before = s.seen;
      // Gone from the box and showing in the conversation.
      const went = async () => {
        const q = await ask('state', { text });
        return q && q.composer && q.value.trim() !== text && q.seen > before && 'sent';
      };

      let pressed = false;
      if (sms.auto && sure) {
        lead.texted = 'maybe'; // from here on, never send again without asking
        const p = await ask('send', { text });
        pressed = !p || p.ok; // no reply counts as pressed
        if (!pressed) lead.texted = undefined;
      }
      if (pressed) {
        const stopAt = Date.now() + 8000;
        while (Date.now() < stopAt) { if (await went()) { await sent(); break; } await sleep(400); }
      } else {
        const why = sms.auto ? (sure ? 'I cannot find the send button. ' : 'I cannot confirm the number. ') : '';
        const a = await choose(`${why}Check the text to ${lead.name}, then press send in RingCentral. I will carry on once it goes.`,
          ['I sent it', "Don't text"], went);
        if (a === "Don't text") { lead.texted = false; await ask('fill', { text: '' }); } else await sent();
      }
      if (lead.texted === true && number) last = { id: lead.id, number };
    }
    if (lead.texted === 'maybe') {
      const a = await choose(`I pressed send for ${lead.name} but cannot see that it went. Did it?`, ['It sent', 'It did not send']);
      if (a === 'It sent') await sent(); else lead.texted = false;
    }
    await closeText();
  }

  // ---------- STOP replies ----------
  // RingCentral shows "This recipient has opted out" in the text window once someone has replied STOP.
  // Returns their number, or '' if they have not. The window can show the previous lead for a moment,
  // so the same new number has to stay for a while before anything counts.
  async function findStop(lead) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      doing('check for STOP');
      say(`Checking if ${lead.name} replied STOP...`);
      await closeText();
      const r = await findRow(lead.id);
      if (!r) throw new Retry(`${lead.name} left the list. Press F8 to move on.`);
      rowButton(r, 'QuestionAnswerRoundedIcon', 'text').click();
      checking = true;
      const end = Date.now() + 8000;
      let number = '', since = 0;
      while (Date.now() < end) {
        await sleep(300);
        checkStop();
        const s = await ask('state'), w = textWindow();
        if (s && s.live) throw new Halt('A call looks live in RingCentral. Finish it first.');
        const ok = s && s.composer && s.to && w && plain(w.textContent).startsWith(plain(lead.name)) && (s.to !== last.number || last.id === lead.id);
        if (!ok || s.to !== number) { number = ok ? s.to : ''; since = Date.now(); continue; }
        if (Date.now() - since < 2000) continue;
        last = { id: lead.id, number };
        await closeText();
        return s.optedOut ? number : '';
      }
    }
    await closeText();
    return null; // could not tell
  }
  async function finishStop() {
    await step(() => addNote(cur));
    await mark(cur);
    stops++;
    cur = null;
  }

  // ---------- notes ----------
  const notesDialog = (name) => [...document.querySelectorAll('[role=dialog]')]
    .find((d) => plain(d.textContent).includes(plain('Lead: ' + name)) && d.querySelector('textarea[placeholder^="Add a note"]'));
  async function addNote(lead) {
    if (lead.noted === true) return closeNotes(lead);
    const note = lead.note || (lead.texted === true ? NOTE_TEXTED : NOTE_NO_TEXT);
    doing('add the note');
    say(`Adding note "${note}" for ${lead.name}...`);
    if (!notesDialog(lead.name)) {
      const r = await findRow(lead.id);
      if (!r) throw new Halt(`I cannot find ${lead.name} in the list. Add the note yourself, then press F7.`);
      rowButton(r, 'TextSnippetIcon', 'notes').click();
    }
    if (!(await until(() => notesDialog(lead.name), 6000))) throw new Retry(`The notes for ${lead.name} did not open. Press F8 to retry.`);
    await sleep(1200); // let older notes load
    const d = notesDialog(lead.name);
    if (!d) throw new Retry(`The notes for ${lead.name} closed by themselves. Press F8 to retry.`);
    const box = d.querySelector('textarea[placeholder^="Add a note"]');
    // React keeps the typed text out of textContent, so a higher count means a saved note.
    const shown = () => { const x = notesDialog(lead.name); return x ? tidy(x.textContent).split(tidy(note)).length : 0; };
    if (lead.noted !== 'maybe') { // from the press on, never save a second note without asking
      lead.notesBefore = shown();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, note);
      box.dispatchEvent(new Event('input', { bubbles: true }));
      const send = await until(() => {
        const icon = d.querySelector('[data-testid=SendIcon]'), b = icon && icon.closest('button');
        return b && !b.disabled && b;
      }, 2000);
      if (!send) throw new Retry('I cannot press the note\'s send button. Press F8 to retry.');
      lead.noted = 'maybe';
      send.click();
    }
    const saved = await until(() => shown() > lead.notesBefore, 6000);
    if (!saved) {
      const a = await choose(`I cannot see the note for ${lead.name}. Is "${note}" there?`, ['It is there', 'Not there']);
      if (a === 'Not there') { lead.noted = false; throw new Halt('Note not saved. Press F8 to retry.'); }
    }
    lead.noted = true;
    await closeNotes(lead);
  }
  async function closeNotes(lead) {
    const d = notesDialog(lead.name);
    if (!d) return;
    d.querySelector('[data-testid=CloseIcon]').closest('button').click();
    if (!(await until(() => !notesDialog(lead.name), 4000))) throw new Retry('The notes window did not close. Close it, then press F8.');
  }

  // ---------- lead status ----------
  // Spotter saves a status with a request to .../leads/<id>/ and refreshes the list separately, sometimes much later.
  // So the save's own result counts, not only what the list shows. Only the address, time and result code are read.
  const saves = new Map(); // lead id -> {at, code}
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      const m = /\/leads\/(\d+)\/(?:\?|$)/.exec(e.name);
      if (m && e.responseStatus) saves.set(m[1], { at: e.startTime, code: e.responseStatus });
    }
  }).observe({ type: 'resource' });
  // Saved, but the list may still show the old status.
  const savedStatus = new Map(); // lead id -> {from, to, until}
  function statusOf(l) {
    const s = savedStatus.get(l.id);
    if (!s) return l.status;
    if (!l.status) return s.to; // still loading
    if (l.status === s.from && Date.now() < s.until) return s.to;
    savedStatus.delete(l.id); // the list has caught up
    return l.status;
  }

  // Only the save itself, or the new status in the list, counts. A lead that is not in the list proves nothing.
  async function statusChanged(lead, since, ms) {
    const end = Date.now() + ms;
    let shownAt = 0;
    do {
      await sleep(300);
      const save = saves.get(lead.id);
      if (save && save.at >= since) {
        if (save.code < 300) return 'saved';
        saves.delete(lead.id);
        if (save.code >= 500 || save.code === 429 || save.code === 408) return ''; // busy: try again
        throw new Halt(`Spotter did not accept the status change for ${lead.name} (error ${save.code}). Check it, then press F8 to retry or F7 to move on.`);
      }
      // The list can show the new status before the save is in, so give the save a moment to answer.
      const there = rows().some((r) => r.dataset.id === lead.id && statusInput(r) && statusInput(r).value.trim() === lead.target);
      if (!there) shownAt = 0;
      else if (!shownAt) shownAt = Date.now();
      else if (Date.now() - shownAt > 2500) return 'shown';
    } while (Date.now() < end);
    return '';
  }
  // Saving a note makes the list redraw, which closes an open menu. Wait until the lead's row holds still.
  async function steadyRow(id) {
    const end = Date.now() + 8000;
    let input = null, since = 0;
    while (Date.now() < end) {
      const r = rowById(id) || await findRow(id);
      if (!r) return null;
      const now = statusInput(r);
      if (!now || now !== input) { input = now; since = Date.now(); } else if (Date.now() - since >= 600) break;
      await sleep(100);
    }
    return findRow(id);
  }
  async function openMenu(r) {
    const input = statusInput(r);
    if (input.getAttribute('aria-expanded') !== 'true') {
      r.querySelector('[data-field=status] .MuiAutocomplete-popupIndicator').click();
    }
    const options = await until(() => {
      const list = document.getElementById(input.getAttribute('aria-controls') || '');
      const all = list ? [...list.querySelectorAll('[role=option]')] : [];
      return all.length && all;
    }, 3000) || [];
    if (options.length) statuses = [...new Set(options.map((o) => o.textContent.trim()).filter(Boolean))];
    return options;
  }
  async function readStatuses(lead) {
    const r = await steadyRow(lead.id);
    if (!r || !(await openMenu(r)).length) throw new Retry('I cannot read the status list. Press F6 to try again.');
    const now = rowById(lead.id), input = now && statusInput(now);
    if (input && input.getAttribute('aria-expanded') === 'true') now.querySelector('[data-field=status] .MuiAutocomplete-popupIndicator').click(); // close it again
  }
  async function pickStatus(lead) {
    const r = await steadyRow(lead.id);
    if (!r) throw new Retry(`I cannot find ${lead.name} in the list, so I could not confirm the status. Check it says ${lead.target}, then press F7 to move on.`);
    if (statusInput(r).value.trim() === lead.target) return;
    const option = (await openMenu(r)).find((o) => o.textContent.trim() === lead.target);
    if (!option) throw new Retry(`I cannot find "${lead.target}" in the status list for ${lead.name}. Set it yourself, then press F7.`);
    option.click();
  }
  async function mark(lead) {
    if (!lead.target) return;
    const since = performance.now(); // a slow save from an earlier try counts too
    await step(async () => {
      doing('mark the status');
      say(`Marking ${lead.name} as ${lead.target}...`);
      if (saves.has(lead.id) && saves.get(lead.id).at >= since && saves.get(lead.id).code < 300) return;
      await pickStatus(lead);
      if (!(await statusChanged(lead, since, 9000))) {
        throw new Retry(`${lead.name} did not change to ${lead.target}. Check it, then press F8 to retry or F7 to move on.`);
      }
    });
    savedStatus.set(lead.id, { from: lead.was, to: lead.target, until: Date.now() + 10 * 60 * 1000 });
    marked++;
  }

  // ---------- dialing ----------
  async function buildQueue() {
    if (!groups.length) throw new Halt('Tick at least one kind of lead to call.');
    doing('read the list');
    say('Reading your list...');
    spots.clear();
    const calls = await recent('calls');
    const seen = new Map();
    await walk((r) => { const l = readRow(r); if (!seen.has(l.id) || !seen.get(l.id).status) seen.set(l.id, l); }, true);
    const all = [...seen.values()];
    if (!all.length) throw new Retry('I see no leads in the list. If there should be some, wait for Spotter to load, then press "Load list".');
    if (all.some((l) => !l.status)) throw new Retry('I cannot see the Lead Status of every lead. Make sure that column is showing, then press "Load list".');
    queue = all.filter((l) => wanted(statusOf(l)) && (calls[l.id] || []).length < MAX_CALLS_24H).map(({ id, name }) => ({ id, name }));
    pos = 0; cur = null; flagged = null; marked = 0; missing = 0; stops = 0;
    scroller().scrollTop = 0;
    return all.length - queue.length;
  }

  // Opens the phone window for a lead and checks it is the right one. Does not call.
  async function openPhone(lead, r) {
    doing('open the phone');
    say(`Opening the phone for ${lead.name}...`);
    // This only opens the window. If a click does nothing, the page is slow or was redrawing, so click again.
    for (let click = 1; !popup(); click++) {
      if (click > 3) throw new Halt('The phone window is not opening, so nobody was called. Spotter may be slow. Press F8 to retry, or refresh Spotter if it keeps happening.');
      const now = click === 1 ? r : await findRow(lead.id);
      if (!now) throw new Retry(`${lead.name} left the list. Press F8 to move on.`);
      rowButton(now, 'LocalPhoneIcon', 'call').click();
      await until(() => { checkStop(); return popup(); }, 5000);
    }
    const ready = await until(() => { checkStop(); const q = popup(); return q && isIdle(q) && q; }, 15000);
    if (!ready) {
      // Never dialed. Close the stuck window, unless it has a hang up button.
      const q = popup(), x = q && callButton(q) && !hangUpButton(q) && q.querySelector('[data-testid=CloseIcon]');
      if (x) { x.closest('button').click(); await until(() => !popup(), 4000); }
      throw Object.assign(new Retry('The phone did not get ready. Nobody was called. Press F8 to retry.'), { tries: 2 });
    }
    await sleep(500);
    checkStop();
    if (!lead.name || !plain(ready.textContent).startsWith(plain(lead.name))) {
      throw new Retry(`The phone is not showing ${lead.name}, so I did not call. Close it and press F8 to retry.`);
    }

    // The pop-up masks the number except its last two digits. Used to check who a text goes to.
    const shown = [ready.innerText, ...[...ready.querySelectorAll('input')].map((i) => i.value)].join(' ');
    const last2 = (shown.match(/X(\d{2})(?!\d)/) || [])[1] || '';
    const from = (shown.match(/\+?1?[\s(.-]*\d{3}[\s).-]*\d{3}[\s.-]*\d{4}/g) || []).map((n) => n.replace(/\D/g, '').slice(-10));
    return { ready, last2, from };
  }

  async function dialNext(approvedId) {
    for (;;) {
      checkStop();
      if (cur && cur.stop) await finishStop();
      rows().forEach((r) => statusOf(readRow(r))); // forget saved statuses the list now shows
      await closeText();
      const p = popup();
      if (p && !isIdle(p)) throw new Halt('A call looks live. Finish it first.');
      await closePopup();
      if (pos >= queue.length) { say(`List finished. ${marked} marked.${stops ? ` ${stops} of them replied STOP.` : ''}${missing ? ` ${missing} skipped because they left the list. Press "Load list" to check again.` : ''}`); return; }

      const lead = queue[pos];
      doing('find the next lead');
      say(`Finding ${lead.name}...`);
      let r = await findRow(lead.id);
      if (!r) { pos++; missing++; continue; } // left the list since we started
      // The notes can show up a moment after the row. If they never do, call anyway.
      await until(() => { const x = rowById(lead.id); return x && readRow(x).note !== null; }, 1000);
      r = rowById(lead.id) || r;
      const now = readRow(r);
      const shownStatus = now.status;
      now.status = statusOf(now);
      if (!wanted(now.status)) { pos++; continue; } // changed since loading, or unticked

      if (approvedId !== lead.id && now.note !== null && OPT_OUT.test(now.note)) {
        flagged = lead;
        say(`Check before calling ${lead.name}. Note says: "${now.note}"`, true);
        return;
      }

      if (stopCheck && !lead.stopChecked && approvedId !== lead.id && GROUPS.fresh.statuses.indexOf(now.status) < 0) {
        const number = await findStop(lead);
        if (number === null) {
          flagged = lead;
          say(`I could not check if ${lead.name} replied STOP. Call anyway, or skip?`, true);
          return;
        }
        if (number) {
          // The phone window shows the last two digits, so make sure it really is this lead. Nobody is called.
          r = await findRow(lead.id);
          if (!r) throw new Retry(`${lead.name} left the list. Press F8 to move on.`);
          const phone = await openPhone(lead, r);
          await closePopup();
          if (!phone.last2 || !number.endsWith(phone.last2)) {
            flagged = lead;
            say(`${lead.name} may have replied STOP, but I cannot confirm the number. Check their texts, then choose.`, true);
            return;
          }
          pos++;
          cur = { ...lead, stop: true, ended: true, noText: true, note: NOTE_STOP, was: shownStatus, target: STOP_STATUS, missed: STOP_STATUS };
          say(`${lead.name} replied STOP. Not calling.`);
          await finishStop();
          continue;
        }
        lead.stopChecked = true;
      }

      doing('countdown');
      for (let s = countdown; s > 0; s--) {
        say(`Calling ${lead.name} in ${s}... (F9 to stop)${now.note === null ? '\nI cannot see the notes for this lead.' : now.note ? '\nNote: ' + now.note : ''}`);
        await sleep(1000);
        checkStop();
      }

      r = await findRow(lead.id);
      if (!r) throw new Retry(`${lead.name} left the list. Press F8 to move on.`);
      const { ready, last2, from } = await openPhone(lead, r);

      doing('dial');
      pos++;
      callButton(ready).click();
      // From here a call may be live, so nothing below may throw something that gets tried again.
      await remember('calls', lead.id).catch(note);
      const started = await until(() => { const q = popup(); return q && !isIdle(q); }, 10000);
      const dialed = { ...lead, last2, from, was: shownStatus, target: NEXT_STATUS[now.status], noText: now.note !== null && OPT_OUT.test(now.note) };
      if (!started) {
        unsure = dialed;
        throw new Halt(`I cannot tell if the call to ${lead.name} is live. I will not dial again until you hang up and click "Call is over".`);
      }
      cur = dialed;
      say(`On call: ${lead.name}\nF8 = no answer: ${template() && !cur.noText ? 'text, ' : ''}note, mark ${cur.target}, next lead\nF6 = they answered: add a note and status\nF7 = next lead, save nothing`);
      return;
    }
  }

  // ---------- actions ----------
  async function run(fn) {
    if (busy) return;
    if (unsure) { say(`Hang up ${unsure.name} yourself, then click "Call is over".`, true); return; }
    // After the extension is updated, the old copy on this page is cut off.
    if (!TEST && !(chrome.runtime && chrome.runtime.id)) { say('The helper was updated. Refresh Spotter, then press "Load list".', true); return; }
    busy = true; stopped = false; draw();
    try { await fn(); } catch (e) {
      if (e.message !== 'Paused.' && !e.final) note(e);
      say(e instanceof Halt ? e.message : 'Something went wrong, so I stopped: ' + e.message, true);
    } finally { doing(''); busy = false; draw(); }
  }
  const start = () => run(async () => {
    formOpen();
    await step(closeText);
    const p = popup();
    if (p && !isIdle(p)) throw new Halt('A call looks live. Finish it first.');
    const left = await step(buildQueue);
    say(`${queue.length} to call, ${left} left out (other status, or called ${MAX_CALLS_24H} times in 24 hours).\nPress F8 to call the first one.`);
  });
  const formOpen = () => { if (answered) throw new Halt(`You said ${cur.name} answered. Press "Save and call next", or "Cancel".`); };
  const noAnswer = () => run(async () => {
    if (!queue) throw new Halt('Press "Load list" first.');
    if (flagged) throw new Halt(`${flagged.name} needs a decision: "Call anyway" or "Skip".`);
    formOpen();
    if (cur) {
      say(`No answer: ${cur.name}. Hanging up...`);
      await step(closeText);
      await step(hangUp);
      await step(closePopup);
      if (!cur.ended) { cur.ended = true; await sleep(1500); } // let RingCentral settle after the call
      await step(() => sendText(cur));
      await step(() => addNote(cur));
      await mark(cur);
      cur = null;
    }
    await step(() => dialNext());
  });
  // Talked to them, or set the status by hand: change nothing and move on.
  const nextOnly = () => run(async () => {
    if (!queue) throw new Halt('Press "Load list" first.');
    if (flagged) throw new Halt(`${flagged.name} needs a decision: "Call anyway" or "Skip".`);
    formOpen();
    await step(closeText);
    const p = popup();
    if (p && !isIdle(p)) throw new Halt('The call looks live. Hang up first, then press F7.');
    cur = null;
    await step(() => dialNext());
  });
  // They answered: open a form for the note and status. It can be filled in during the call.
  const theyAnswered = () => run(async () => {
    if (!cur) throw new Halt('There is no call to save. Call a lead first.');
    if (answered) return;
    if (!statuses.length) { say('Reading the status list...'); await step(() => readStatuses(cur)); }
    if (!cur.note) { cur.noted = false; cur.missed = cur.target; $('#anote').value = ''; } // a "Na" from before does not count
    $('#astatus').replaceChildren(new Option('Choose a status', ''), new Option('Leave it as it is', '-'), ...statuses.map((t) => new Option(t, t)));
    answered = true;
    say(`${cur.name} answered. Add your note and status. When the call is over, press "Save and call next".`);
  });
  const saveAnswer = () => run(async () => {
    const text = tidy($('#anote').value), status = $('#astatus').value;
    if (!text) throw new Halt('Type a note first.');
    if (!status) throw new Halt('Choose a status first.');
    // Never hangs up here: they may still be talking.
    const p = popup();
    if (p && !isIdle(p)) throw new Halt('The call looks live. Hang up first, then press "Save and call next".');
    const lead = cur;
    if (lead.noted !== true && lead.noted !== 'maybe') lead.note = text;
    lead.target = status === '-' ? '' : status;
    await step(closeText);
    await step(closePopup);
    lead.ended = true;
    await step(() => addNote(lead));
    await mark(lead);
    answered = false; cur = null;
    await step(() => dialNext());
  });
  function cancelAnswer() {
    if (busy || !answered) return;
    answered = false;
    cur.target = cur.missed;
    if (!cur.noted) cur.note = '';
    say(`${cur.name} is not marked yet.\nF8 = no answer\nF6 = they answered\nF7 = next lead, save nothing`);
  }
  const callAnyway = () => run(async () => { const id = flagged.id; flagged = null; await step(() => dialNext(id)); });
  const skip = () => run(async () => { flagged = null; pos++; await step(() => dialNext()); });
  function callOver() {
    if (busy || !unsure) return;
    cur = unsure; unsure = null;
    say(`${cur.name} is not marked yet.\nF8 = no answer, mark ${cur.target}, next lead\nF6 = they answered: add a note and status\nF7 = leave the status alone, next lead`);
  }
  function copyDetails() {
    const text = `Version ${VERSION}\n${phoneDetails()}\nRecent problems:\n${problems.join('\n') || 'none'}\nSteps:\n${trail.map((t) => `${t.at} ${t.what}${t.took === undefined ? '' : ` ${t.took}s`}`).join('\n') || 'none'}`;
    say('Bug report:\n' + text);
    navigator.clipboard.writeText(text).then(() => say('Copied. Paste this where you report the bug:\n' + text), () => {});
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
    input{font:inherit;color:#f2f4f6;background:#2a3138;border:1px solid #46505a;border-radius:6px;width:52px;padding:3px 6px}
    select,textarea{font:inherit;color:#f2f4f6;background:#2a3138;border:1px solid #46505a;border-radius:6px;padding:3px 6px;box-sizing:border-box}
    select{max-width:180px} textarea,.w3{width:100%;box-sizing:border-box;margin:6px 0 0} textarea{margin-bottom:6px} .w2{width:150px}
    input[type=checkbox]{width:auto} summary{cursor:pointer;margin-top:8px} .p{box-sizing:border-box;max-height:calc(100vh - 16px);overflow:auto}
    .h{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;cursor:move;user-select:none;touch-action:none;color:#9aa5b0}
    #groups label{display:inline-block;margin-left:8px;color:#f2f4f6} #choice{margin-top:6px} #choice:empty{display:none}
    details[open]{max-height:45vh;overflow:auto} [hidden]{display:none}
  </style><div class="p"><div class="h" title="Drag to move"><span>Lead Dialer <span id="ver"></span></span><button id="min" aria-expanded="true">Minimise</button></div>
    <div class="m" role="status"></div><div id="body"><div class="b">
    <button id="load">Load list</button><button id="na" class="g">No answer / call next (F8)</button>
    <button id="ans" class="g">They answered (F6)</button>
    <button id="next">Next, don't mark (F7)</button><button id="pause">Stop (F9)</button>
    <button id="any">Call anyway</button><button id="skip">Skip</button>
    <button id="over" class="g">Call is over</button><button id="info">Copy bug report</button></div><div class="b" id="choice"></div>
    <div id="form" hidden><label class="t">Note <textarea id="anote" rows="3"></textarea></label>
      <label class="t">Status <select id="astatus"></select></label>
      <div class="b" style="margin-top:8px"><button id="asave" class="g">Save and call next</button><button id="acancel">Cancel</button></div></div>
    <div class="t" id="groups" role="group" aria-label="Which leads to call">Call leads marked:</div>
    <label class="t"><input id="stopc" type="checkbox"> Before 1st and 2nd attempts, check for a STOP reply (slower)</label>
    <label class="t">Text on no answer <select id="use"></select></label>
    <label class="t">Countdown before each call <input id="secs" type="number" min="1" max="30" step="1"> seconds</label>
    <details><summary>Text settings</summary>
      <label class="t">Your name <input id="me" class="w2"></label>
      <label class="t">Company <input id="company" class="w2"></label>
      <label class="t"><input id="auto" type="checkbox"> Press send for me</label>
      <div class="t">Edit the chosen template. [Name], [Me] and [Company] fill in by themselves.</div>
      <input id="tname" class="w3" aria-label="Template name" placeholder="Template name">
      <textarea id="ttext" rows="5" aria-label="Template text"></textarea>
      <div class="b"><button id="tsave">Save</button><button id="tnew">Save as new</button><button id="tdel">Delete</button></div>
      <div class="t" id="tmsg" role="status"></div>
    </details></div><div class="c"></div></div>`;
  const $ = (s) => root.querySelector(s);
  $('#ver').textContent = TEST ? VERSION : 'v' + VERSION;
  let spot = null;  // where it was dragged to
  let min = false;
  function minimise(on) {
    min = on;
    $('#body').hidden = on;
    $('#min').textContent = on ? 'Open' : 'Minimise';
    $('#min').setAttribute('aria-expanded', String(!on));
  }
  function say(text, warn) { $('.m').textContent = text; $('.m').classList.toggle('w', !!warn); draw(); }
  function count() {
    const secs = busy && !choice && since ? Math.round((Date.now() - since) / 1000) : 0;
    $('.c').textContent = [queue && `${Math.min(pos, queue.length)} of ${queue.length} done, ${marked} marked`,
      secs >= 5 && `this step: ${secs}s`].filter(Boolean).join(' · ');
  }
  setInterval(() => { if (busy) count(); }, 1000);
  function draw() {
    if (min && (flagged || choice || unsure || answered)) minimise(false); // its buttons are needed
    $('#form').hidden = !answered;
    $('#anote').disabled = busy || !!(cur && cur.note && cur.noted); // already saved
    $('#ans').disabled = busy || !cur || answered;
    for (const id of ['load', 'na', 'next', 'any', 'skip', 'astatus', 'asave', 'acancel']) $('#' + id).disabled = busy;
    $('#over').hidden = !unsure;
    $('#choice').replaceChildren(...(choice ? choice.options.map((o) => {
      const b = document.createElement('button');
      const { pick } = choice;
      b.textContent = o; b.className = 'g'; b.onclick = () => pick(o);
      return b;
    }) : []));
    $('#any').hidden = $('#skip').hidden = !flagged;
    count();
  }
  $('#load').onclick = start; $('#na').onclick = noAnswer; $('#next').onclick = nextOnly;
  $('#pause').onclick = pause; $('#any').onclick = callAnyway; $('#skip').onclick = skip;
  $('#ans').onclick = theyAnswered; $('#asave').onclick = saveAnswer; $('#acancel').onclick = cancelAnswer;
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
  $('#stopc').onchange = () => { stopCheck = $('#stopc').checked; chrome.storage.local.set({ stopCheck }); };
  chrome.storage.local.get('stopCheck').then((v) => { if (v.stopCheck === true) { stopCheck = true; $('#stopc').checked = true; } });
  // ---------- which leads to call ----------
  for (const [key, g] of Object.entries(GROUPS)) {
    const l = document.createElement('label'), box = document.createElement('input');
    box.type = 'checkbox'; box.id = 'g-' + key; box.checked = true;
    box.onchange = () => {
      groups = Object.keys(GROUPS).filter((k) => $('#g-' + k).checked);
      chrome.storage.local.set({ groups });
      if (queue && !busy && !cur && !flagged && !unsure) say('Press "Load list" to use the new choice.');
    };
    l.append(box, ' ' + g.label);
    $('#groups').append(l);
  }
  chrome.storage.local.get('groups').then((v) => {
    if (!Array.isArray(v.groups)) return;
    groups = v.groups.filter((k) => GROUPS[k]);
    for (const k of Object.keys(GROUPS)) $('#g-' + k).checked = groups.includes(k);
  });

  // ---------- text settings ----------
  const saveSms = () => chrome.storage.local.set({ sms });
  function drawSms() {
    const none = new Option("Don't text", '');
    $('#use').replaceChildren(none, ...sms.templates.map((t) => new Option(t.name, t.name)));
    if (!template()) sms.use = '';
    $('#use').value = sms.use;
    $('#me').value = sms.me; $('#company').value = sms.company; $('#auto').checked = sms.auto;
    const t = template();
    $('#tname').value = t ? t.name : ''; $('#ttext').value = t ? t.text : '';
    $('#tsave').disabled = $('#tdel').disabled = !t;
    $('#tmsg').textContent = '';
  }
  $('#use').onchange = () => { sms.use = $('#use').value; saveSms(); drawSms(); };
  $('#me').onchange = () => { sms.me = $('#me').value; saveSms(); };
  $('#company').onchange = () => { sms.company = $('#company').value; saveSms(); };
  $('#auto').onchange = () => { sms.auto = $('#auto').checked; saveSms(); };
  function saveTemplate(asNew) {
    const name = $('#tname').value.trim(), text = $('#ttext').value.trim(), old = asNew ? null : template();
    if (!name || !text) { $('#tmsg').textContent = 'Add a name and some text first.'; return; }
    if (sms.templates.some((t) => t !== old && t.name === name)) { $('#tmsg').textContent = 'That name is taken.'; return; }
    sms.templates = old ? sms.templates.map((t) => (t === old ? { name, text } : t)) : [...sms.templates, { name, text }];
    sms.use = name;
    saveSms(); drawSms();
    $('#tmsg').textContent = 'Saved.';
  }
  $('#tsave').onclick = () => saveTemplate(false);
  $('#tnew').onclick = () => saveTemplate(true);
  $('#tdel').onclick = () => { sms.templates = sms.templates.filter((t) => t !== template()); sms.use = ''; saveSms(); drawSms(); };
  chrome.storage.local.get('sms').then((v) => { if (v.sms) sms = { ...sms, ...v.sms }; drawSms(); });

  // ---------- moving and minimising ----------
  const panel = $('.p');
  function keepOnScreen() {
    if (!spot) return;
    const x = Math.max(0, Math.min(spot.x, innerWidth - panel.offsetWidth));
    const y = Math.max(0, Math.min(spot.y, innerHeight - panel.offsetHeight));
    Object.assign(panel.style, { left: x + 'px', top: y + 'px', bottom: 'auto' });
  }
  $('.h').addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    const b = panel.getBoundingClientRect(), dx = e.clientX - b.left, dy = e.clientY - b.top;
    try { $('.h').setPointerCapture(e.pointerId); } catch { /* still works without it */ }
    const move = (m) => { spot = { x: m.clientX - dx, y: m.clientY - dy }; keepOnScreen(); };
    const end = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      if (!spot) return;
      const r = panel.getBoundingClientRect();
      spot = { x: r.left, y: r.top };
      chrome.storage.local.set({ spot });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    e.preventDefault();
  });
  $('#min').onclick = () => { minimise(!min); chrome.storage.local.set({ min }); };
  window.addEventListener('resize', keepOnScreen);
  new ResizeObserver(keepOnScreen).observe(panel);
  chrome.storage.local.get(['spot', 'min']).then((v) => {
    if (v.spot) spot = v.spot;
    if (v.min && !flagged && !choice && !unsure) minimise(true);
    keepOnScreen();
  });

  say('Set up your filters, then press "Load list".');

  const onLeads = () => location.pathname.replace(/\/$/, '').endsWith('/leads') || location.protocol === 'file:';
  window.addEventListener('keydown', (e) => {
    const act = { F6: theyAnswered, F7: nextOnly, F8: noAnswer, F9: pause }[e.key];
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
