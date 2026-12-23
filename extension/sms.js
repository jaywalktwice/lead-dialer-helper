// Runs inside the RingCentral frame. Fills the message box, and presses send only when asked to.
(() => {
  'use strict';
  const LIVE = location.hostname === 'apps.ringcentral.com';
  const PARENT = 'https://tms.spotter.ai';

  const visible = (el) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
  const box = () => [...document.querySelectorAll('textarea')]
    .find((t) => /message/i.test(t.placeholder) && visible(t)) || null;
  const squash = (s) => s.replace(/\s+/g, ' ').trim();
  const pageText = () => squash(document.body.innerText || '');
  const count = (text) => pageText().split(squash(text)).length - 1;
  // Full phone numbers shown in this window, as their last 10 digits.
  const numbers = () => [...new Set((pageText().match(/\+?1?[\s(.-]*\d{3}[\s).-]*\d{3}[\s.-]*\d{4}/g) || [])
    .map((n) => n.replace(/\D/g, '').slice(-10)))];

  // The number in the "To" box, and RingCentral's own notice when that person has replied STOP.
  const to = () => { const m = /\bTo:? \+?1?[\s(.-]*(\d{3})[\s).-]*(\d{3})[\s.-]*(\d{4})(?!\d)/.exec(pageText()); return m ? m.slice(1).join('') : ''; };
  const optedOut = () => /recipient has opted out/i.test(pageText());

  // The send control sits on the message box's own line, at its right.
  function sendButton(t) {
    const a = t.getBoundingClientRect();
    let p = t.parentElement;
    for (let i = 0; p && i < 7; i++, p = p.parentElement) {
      const all = [...p.querySelectorAll('button,[role=button]')].filter(visible);
      const named = all.filter((b) => /\bsend\b/i.test([b.title, b.getAttribute('aria-label'), b.dataset.sign].join(' ')));
      if (named.length === 1) return named[0];
      const beside = all.filter((b) => {
        const r = b.getBoundingClientRect(), y = r.top + r.height / 2;
        return y > a.top - 12 && y < a.bottom + 12 && r.left + r.width / 2 > a.left + a.width * 0.8;
      });
      if (beside.length === 1) return beside[0];
      if (beside.length > 1) return null;
    }
    return null;
  }

  const actions = {
    state: ({ text }) => {
      const t = box();
      const live = [...document.querySelectorAll('button,[role=button]')].some((b) => visible(b)
        && /hang\s*up|end call/i.test([b.title, b.getAttribute('aria-label'), b.dataset.sign, b.textContent].join(' ')));
      return { live, composer: !!t, value: t ? t.value : '', seen: text ? count(text) : 0, numbers: numbers(), to: to(), optedOut: optedOut() };
    },
    fill: ({ text }) => {
      const t = box();
      if (!t) return { ok: false };
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, text);
      t.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: t.value === text };
    },
    send: ({ text }) => {
      const t = box();
      const b = t && t.value === text && sendButton(t);
      if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true') return { ok: false };
      b.click();
      return { ok: true };
    },
  };

  window.addEventListener('message', (e) => {
    if (e.source !== window.parent || (LIVE && e.origin !== PARENT)) return;
    const m = e.data;
    if (!m || m.ldh !== 'ask' || !Object.hasOwn(actions, m.action)) return;
    window.parent.postMessage({ ldh: 'answer', id: m.id, result: actions[m.action](m) }, LIVE ? PARENT : '*');
  });
})();
