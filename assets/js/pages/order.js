// zarda.shop/order — order status for the customer.
//   /order?id=ZR-…&t=<token>  → shows the order (link from checkout / from the manager)
//   /order                    → «find my order» form (number + last 4 phone digits) and orders remembered in this browser
// The status is changed by the owner (Telegram buttons or zarda.shop/admin); see lib/siteorders.js.
import { STORE } from '/data/products.js';
import { initLayout } from '/assets/js/layout.js';
import { esc, money } from '/assets/js/store.js';
import { t, lang, pName, colorName } from '/assets/js/i18n.js';

initLayout();

const $ = (id) => document.getElementById(id);
const MINE = 'zarda_orders';
const MAIN = ['new', 'confirmed', 'making', 'shipped', 'delivered'];
const when = (ms) => new Date(ms).toLocaleString(lang === 'uz' ? 'uz-UZ' : 'ru-RU', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

function mine() { try { return JSON.parse(localStorage.getItem(MINE) || '[]').filter((o) => o && o.id && o.t); } catch { return []; } }
function remember(id, tok) {
  try { localStorage.setItem(MINE, JSON.stringify([{ id, t: tok, at: Date.now() }, ...mine().filter((o) => o.id !== id)].slice(0, 10))); } catch { /* ignore */ }
}
const link = (id, tok) => `/order?id=${encodeURIComponent(id)}&t=${encodeURIComponent(tok)}`;

async function fetchOrder(qs) {
  const r = await fetch(`/api/order?${qs}`, { cache: 'no-store' });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.ok) { const e = new Error(data.error || 'error'); e.status = r.status; throw e; }
  return data;
}

function render(o) {
  const st = Object.fromEntries(o.statuses.map((s) => [s.id, s]));
  const cur = st[o.status] || st.new;
  const L = (s) => (lang === 'uz' ? s.uz : s.ru);
  const T = (s) => (lang === 'uz' ? s.uzText : s.ruText);
  const reached = Object.fromEntries(o.history.map((h) => [h.s, h.at]));
  const idx = MAIN.indexOf(o.status);
  const cancelled = o.status === 'cancelled';
  const steps = MAIN.map((id, i) => {
    const s = st[id];
    const state = cancelled ? (reached[id] ? 'done' : 'todo') : i < idx ? 'done' : i === idx ? 'now' : 'todo';
    return `<li class="os-step is-${state}"><span class="os-dot" aria-hidden="true">${state === 'done' ? '✓' : i + 1}</span>
      <span class="os-step-t">${esc(L(s))}</span>${reached[id] && state !== 'todo' ? `<span class="os-step-d">${esc(when(reached[id]))}</span>` : ''}</li>`;
  }).join('');
  $('osTitle').textContent = t('orderNo', { id: o.id });
  document.title = `${t('orderStatus')} ${o.id} — MAVIEN`;
  $('osView').innerHTML = `
    <div class="os-status ${cancelled ? 'is-cancelled' : ''}">
      <p class="eyebrow">${esc(t('orderStatus'))}</p>
      <p class="os-now display">${esc(cur.emoji)} ${esc(L(cur))}</p>
      <p class="os-text">${esc(T(cur))}</p>
      <p class="muted small">${esc(t('osPlaced', { d: when(o.createdAt) }))}${o.updatedAt && o.updatedAt !== o.createdAt ? ` · ${esc(t('osUpdated', { d: when(o.updatedAt) }))}` : ''}</p>
    </div>
    ${cancelled ? '' : `<ol class="os-steps">${steps}</ol>`}
    ${o.note ? `<div class="os-note"><p class="eyebrow">${esc(t('osNote'))}</p><p>${esc(o.note).replace(/\n/g, '<br>')}</p></div>` : ''}
    <div class="os-grid">
      <div class="os-card">
        <h2 class="display h-m">${esc(t('osItems'))}</h2>
        <ul class="os-items">${o.items.map((i) => `<li><span>${esc(pName(i))}<small>${esc(i.size)} · ${esc(colorName(i.color))} · ${i.qty} ${lang === 'uz' ? 'dona' : 'шт.'}</small></span><b>${esc(money(i.total))}</b></li>`).join('')}</ul>
        <p class="os-total"><span>${esc(t('osTotal'))}</span><b>${esc(money(o.total))}</b></p>
        <p class="muted small">${esc(t('osDelivery'))}${o.city ? ` · ${esc(t('osCity'))}: ${esc(o.city)}` : ''}</p>
      </div>
      <div class="os-card">
        <h2 class="display h-m">${esc(t('osQuestions'))}</h2>
        <p><a class="btn btn-full" href="https://t.me/${esc(STORE.telegram)}" target="_blank" rel="noopener">${esc(t('osWrite'))} @${esc(STORE.telegram)}</a></p>
        <p><a class="link" href="/order" id="osAnother">${esc(t('osAnother'))}</a></p>
      </div>
    </div>`;
  $('osView').hidden = false;
  $('osFindBox').hidden = true;
}

function showFind(msg = '') {
  $('osView').hidden = true;
  $('osFindBox').hidden = false;
  $('osErr').textContent = msg; $('osErr').hidden = !msg;
  const list = mine();
  $('osMineBox').hidden = !list.length;
  $('osMine').innerHTML = list.map((o) => `<li><a href="${esc(link(o.id, o.t))}"><span>${esc(o.id)}</span><small>${esc(when(o.at))}</small></a></li>`).join('');
}

async function load(id, tok) {
  $('osLoading').hidden = false;
  try {
    const { order } = await fetchOrder(`id=${encodeURIComponent(id)}&t=${encodeURIComponent(tok)}`);
    remember(order.id, tok);
    render(order);
  } catch (e) {
    showFind(e.status === 404 ? t('osNotFound') : t('osUnavailable'));
  } finally { $('osLoading').hidden = true; }
}

const params = new URLSearchParams(location.search);
const qId = (params.get('id') || '').trim().toUpperCase();
const qT = params.get('t') || '';
if (qId && qT) load(qId, qT); else showFind();

// Refresh when the customer comes back to the tab.
document.addEventListener('visibilitychange', () => {
  const p = new URLSearchParams(location.search);
  if (document.visibilityState === 'visible' && p.get('id') && p.get('t') && !$('osView').hidden) load(p.get('id').toUpperCase(), p.get('t'));
});

$('osForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = $('osId').value.trim().toUpperCase().replace(/\s+/g, '');
  const p = $('osP').value.replace(/\D/g, '');
  if (!id || p.length !== 4) { showFind(t('osNotFound')); return; }
  const btn = $('osBtn'); btn.disabled = true;
  try {
    const data = await fetchOrder(`id=${encodeURIComponent(id)}&p=${p}`);
    remember(data.order.id, data.token);
    history.replaceState(null, '', link(data.order.id, data.token));
    render(data.order);
  } catch (err) {
    showFind(err.status === 429 ? t('osRate') : err.status === 404 ? t('osNotFound') : t('osUnavailable'));
  } finally { btn.disabled = false; }
});
