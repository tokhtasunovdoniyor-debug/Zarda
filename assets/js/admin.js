// zarda.shop/admin — Instagram publishing panel. Talks only to /api/ig (same origin, session cookie).
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const FORMAT = { PHOTO: 'Фото', CAROUSEL: 'Карусель', REELS: 'Reels' };
const TZ = 5 * 60;
const fmt = (ts) => { if (!ts) return '—'; const d = new Date(ts + TZ * 60000).toISOString(); return `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)} ${d.slice(11, 16)}`; };
const rel = (u) => String(u).replace(/^https:\/\/zarda\.shop/, ''); // show photos from the same origin (CSP)

let S = { state: null, products: [], posts: [], statuses: {}, current: null, slide: 0 };

function toast(msg, err = false) {
  const t = document.createElement('div');
  t.className = `toast${err ? ' err' : ''}`; t.textContent = msg;
  document.body.append(t); setTimeout(() => t.remove(), err ? 6000 : 3000);
}

async function api(action, data) {
  const opts = data === undefined
    ? { credentials: 'same-origin' }
    : { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Zarda-Admin': '1' }, body: JSON.stringify({ action, ...data }) };
  const r = await fetch(data === undefined ? `/api/ig?action=${action}` : '/api/ig', opts);
  const j = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
  if (r.status === 401 && j.auth === false) { showLogin(j.configured); throw new Error('Нужен вход'); }
  if (!j.ok && j.error) throw new Error(j.error);
  return j;
}

function confirmBox(title, html, yes = 'Опубликовать') {
  const d = $('#confirm');
  $('#cTitle').textContent = title; $('#cBody').innerHTML = html; $('#cYes').textContent = yes;
  d.showModal();
  return new Promise((resolve) => {
    const done = (v) => { d.close(); $('#cYes').onclick = $('#cNo').onclick = null; resolve(v); };
    $('#cYes').onclick = () => done(true); $('#cNo').onclick = () => done(false);
  });
}

// ---- auth ----
function showLogin(configured = true) {
  $('#app').classList.add('hidden'); $('#loginView').classList.remove('hidden');
  if (!configured) $('#loginErr').textContent = 'ADMIN_PASSWORD ещё не задан в Vercel → Settings → Environment Variables.';
}
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { await api('login', { password: $('#pw').value }); $('#pw').value = ''; boot(); } catch (err) { $('#loginErr').textContent = err.message; }
});

// ---- tabs ----
function tab(name) {
  $$('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  $$('section[data-view]').forEach((s) => s.classList.toggle('hidden', s.dataset.view !== name));
  if (name === 'history') renderHistory();
  if (name === 'analytics') loadAnalytics();
  if (name === 'log') loadLog();
  if (name === 'auto') renderAuto();
  if (name === 'prepare') renderDrafts();
  if (name === 'orders') loadOrders();
}
$('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button[data-tab]'); if (b) tab(b.dataset.tab); });

// ---- data ----
async function refresh() {
  const [st, pr, po] = await Promise.all([api('state'), api('products'), api('posts')]);
  S.state = st; S.statuses = st.statuses; S.products = pr.products; S.posts = po.posts;
  const ig = st.instagram;
  $('#conn').innerHTML = ig.connected ? `Instagram: @${esc(ig.username)} ✓` : '<span style="color:#ffb4a8">Instagram не подключён</span>';
  const warn = [];
  if (!ig.connected) warn.push(`Instagram не подключён — <a href="#" data-goto="auto">подключить</a>. До подключения можно готовить и проверять посты.`);
  if (!st.telegram) warn.push('Telegram-уведомления не настроены (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID).');
  if (!st.cronSecret) warn.push('Планировщик не настроен: добавьте IG_CRON_SECRET в Vercel и задачу на cron-job.org (см. «Автопубликация»).');
  if (!st.ai) warn.push('AI не подключён (нет ANTHROPIC_API_KEY) — подписи строятся по шаблону из данных товара.');
  $('#alerts').innerHTML = warn.map((w) => `<div class="warn">${w}</div>`).join('');
  const cats = [...new Map(S.products.map((p) => [p.category, p.categoryName])).entries()];
  const sel = $('#pCat'); const cur = sel.value;
  sel.innerHTML = '<option value="">Все категории</option>' + cats.map(([id, n]) => `<option value="${esc(id)}">${esc(n)}</option>`).join('');
  sel.value = cur;
  const hs = $('#hState'); const hv = hs.value;
  hs.innerHTML = '<option value="">Все статусы</option>' + Object.entries(S.statuses).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('');
  hs.value = hv;
  renderProducts();
}
document.addEventListener('click', (e) => { const a = e.target.closest('[data-goto]'); if (a) { e.preventDefault(); tab(a.dataset.goto); } });

// ---- Товары ----
function badge(p) {
  if (!p.inStock) return '<span class="badge b-out">Нет в наличии</span>';
  if (p.lastPost && !['rejected', 'published'].includes(p.lastPost.status)) return `<span class="badge b-${p.lastPost.status}">${esc(S.statuses[p.lastPost.status])}</span>`;
  return p.published ? '<span class="badge b-published">Опубликован</span>' : '<span class="badge">Не публиковался</span>';
}
function renderProducts() {
  const q = $('#pSearch').value.trim().toLowerCase(); const c = $('#pCat').value; const st = $('#pState').value;
  const list = S.products.filter((p) => {
    if (q && !`${p.name} ${p.id}`.toLowerCase().includes(q)) return false;
    if (c && p.category !== c) return false;
    if (st === 'new') return p.inStock && !p.published && !(p.lastPost && ['draft', 'pending', 'approved', 'publishing'].includes(p.lastPost.status));
    if (st === 'published') return p.published;
    if (st === 'work') return p.lastPost && ['draft', 'pending', 'approved', 'publishing', 'failed'].includes(p.lastPost.status);
    if (st === 'out') return !p.inStock;
    return true;
  });
  $('#pCount').textContent = `· ${list.length} из ${S.products.length}`;
  $('#pGrid').innerHTML = list.map((p) => `
    <div class="prod">
      <img src="${esc(rel(p.images[0] || ''))}" alt="" loading="lazy">
      <div class="b">
        <div class="n">${esc(p.name)}</div>
        <div class="muted">${esc(p.id)} · ${esc(p.categoryName)}</div>
        <div class="muted">${p.price ? `${p.price.toLocaleString('ru-RU')} сум` : 'Цена не указана'} · ${p.images.length} фото${p.sizeRange ? ` · ${esc(p.sizeRange)}` : ''}</div>
        <div>${badge(p)} ${p.isNew ? '<span class="badge">Новинка</span>' : ''}</div>
        <div class="row" style="margin-top:auto;padding-top:6px">
          ${p.lastPost?.permalink ? `<a class="btn ghost small" href="${esc(p.lastPost.permalink)}" target="_blank" rel="noopener">Instagram</a>` : ''}
          ${p.lastPost && ['draft', 'pending', 'approved', 'failed', 'manual'].includes(p.lastPost.status)
            ? `<button class="btn ghost small" data-open="${esc(p.lastPost.id)}">Открыть пост</button>`
            : `<button class="btn small" data-make="${esc(p.id)}" ${p.inStock ? '' : 'disabled'}>${p.published ? 'Повторить…' : 'Подготовить пост'}</button>`}
        </div>
      </div>
    </div>`).join('') || '<p class="muted">Ничего не найдено.</p>';
}
['#pSearch', '#pCat', '#pState'].forEach((s) => $(s).addEventListener('input', renderProducts));
$('#pGrid').addEventListener('click', async (e) => {
  const open = e.target.closest('[data-open]');
  if (open) { openPost(open.dataset.open); return; }
  const b = e.target.closest('[data-make]'); if (!b) return;
  const p = S.products.find((x) => x.id === b.dataset.make);
  let allowRepeat = false;
  if (p.published) {
    allowRepeat = await confirmBox('Повторная публикация', `«${esc(p.name)}» уже публиковался в Instagram. Разрешить повторную публикацию этого товара?`, 'Разрешить повтор');
    if (!allowRepeat) return;
  }
  b.disabled = true; b.textContent = 'Готовлю…';
  try {
    const { post } = await api('draft', { productId: p.id, allowRepeat });
    await refresh(); tab('prepare'); openPost(post.id);
    if (post.aiError) toast(post.aiError, true);
  } catch (err) { toast(err.message, true); b.disabled = false; b.textContent = 'Подготовить пост'; }
});

// ---- Подготовка ----
function renderDrafts() {
  const work = S.posts.filter((p) => ['draft', 'pending', 'approved', 'failed', 'manual'].includes(p.status));
  $('#drafts').innerHTML = `<h2>Посты в работе</h2>${work.length ? `<table><tr><th></th><th>Товар</th><th>Формат</th><th>Статус</th><th>Время</th><th></th></tr>${work.map((p) => `
    <tr><td><img src="${esc(rel(p.images[0]))}" style="width:40px;height:50px;object-fit:cover;border-radius:4px"></td>
    <td>${esc(p.productName)}<div class="muted">${esc(p.productId)}</div></td><td>${FORMAT[p.format]} · ${p.lang.toUpperCase()}</td>
    <td><span class="badge b-${p.status}">${esc(S.statuses[p.status])}</span>${p.error ? `<div class="muted" style="color:var(--err)">${esc(p.error)}</div>` : ''}</td>
    <td>${p.scheduledAt ? fmt(p.scheduledAt) : 'сразу'}</td><td><button class="btn ghost small" data-open="${p.id}">Открыть</button></td></tr>`).join('')}</table>`
    : '<p class="muted">Нет постов в работе. Выберите товар во вкладке «Товары».</p>'}`;
}
$('#drafts').addEventListener('click', (e) => { const b = e.target.closest('[data-open]'); if (b) openPost(b.dataset.open); });

function openPost(id) {
  const post = S.posts.find((p) => p.id === id);
  if (!post) { toast('Пост не найден', true); return; }
  if ($('section[data-view="prepare"]').classList.contains('hidden')) tab('prepare');
  S.current = structuredClone(post); S.slide = 0;
  renderEditor();
  $('#editor').scrollIntoView({ behavior: 'smooth' });
}

function renderEditor() {
  const p = S.current; const prod = S.products.find((x) => x.id === p.productId) || { images: p.images, name: p.productName };
  const ed = $('#editor'); ed.classList.remove('hidden');
  const locked = ['published', 'publishing', 'rejected'].includes(p.status);
  const img = p.images[S.slide] || p.images[0];
  ed.innerHTML = `
  <div class="row" style="justify-content:space-between"><h2 style="margin:0">${esc(p.productName)} <span class="badge b-${p.status}">${esc(S.statuses[p.status])}</span></h2>
    <a class="btn ghost small" href="/product?id=${encodeURIComponent(p.productId)}" target="_blank" rel="noopener">Страница товара ↗</a></div>
  ${p.error ? `<div class="warn" style="margin-top:10px">${esc(p.error)}</div>` : ''}
  <div class="editor" style="margin-top:12px">
    <div>
      <div class="ig">
        <div class="ig-top"><div class="ig-av">ZR</div>${esc(S.state?.instagram?.username || 'zarda')}</div>
        <div class="ig-frame ${p.fit}">
          <img src="${esc(rel(img))}" alt="">
          ${p.images.length > 1 && p.format === 'CAROUSEL' ? `<button class="ig-nav" style="left:8px" data-slide="-1">‹</button><button class="ig-nav" style="right:8px" data-slide="1">›</button>` : ''}
        </div>
        <div class="ig-dots">${p.format === 'CAROUSEL' ? p.images.map((_, i) => (i === S.slide ? '●' : '○')).join('') : '&nbsp;'}</div>
        <div class="ig-cap"><b>${esc(S.state?.instagram?.username || 'zarda')}</b> ${esc(p.caption)}</div>
      </div>
      <p class="muted">Предпросмотр: кадр 4:5 (1080×1350), как в ленте. Цвет и детали фото не меняются.</p>
    </div>
    <div>
      <h3>Фото (порядок = порядок в карусели, первое — обложка)</h3>
      <div class="thumbs">${prod.images.map((u) => { const i = p.images.indexOf(u); return `<label><input type="checkbox" data-img="${esc(u)}" ${i >= 0 ? 'checked' : ''} ${locked ? 'disabled' : ''}><img src="${esc(rel(u))}" alt="">${i >= 0 ? `<span>${i + 1}</span>` : ''}</label>`; }).join('')}</div>
      <div class="row" style="margin-top:10px">
        <label>Формат <select id="eFormat" ${locked ? 'disabled' : ''}>
          <option value="CAROUSEL" ${p.format === 'CAROUSEL' ? 'selected' : ''}>Карусель</option>
          <option value="PHOTO" ${p.format === 'PHOTO' ? 'selected' : ''}>Одно фото</option>
          <option value="REELS" ${p.format === 'REELS' ? 'selected' : ''}>Reels (вручную)</option></select></label>
        <label>Язык <select id="eLang" ${locked ? 'disabled' : ''}><option value="ru" ${p.lang === 'ru' ? 'selected' : ''}>Русский</option><option value="uz" ${p.lang === 'uz' ? 'selected' : ''}>Oʻzbekcha</option></select></label>
        <label>Кадр <select id="eFit" ${locked ? 'disabled' : ''}><option value="cover" ${p.fit === 'cover' ? 'selected' : ''}>Заполнить</option><option value="contain" ${p.fit === 'contain' ? 'selected' : ''}>Целиком</option></select></label>
      </div>
      <h3>Подпись <span class="muted" id="capLen"></span></h3>
      <textarea id="eCaption" ${locked ? 'disabled' : ''}>${esc(p.caption)}</textarea>
      ${p.variants?.length > 1 || S.state?.ai ? `<h3>Варианты текста</h3><div class="variants" id="variants">${(p.variants || []).map((v, i) => `<button type="button" data-var="${i}">${esc(v)}</button>`).join('')}</div>
        ${S.state?.ai && !locked ? '<button class="btn ghost small" id="eAi" type="button">✨ Новые варианты AI</button>' : ''}` : ''}
      <h3>Когда</h3>
      <div class="row"><input type="datetime-local" id="eWhen" ${locked ? 'disabled' : ''} value="${p.scheduledAt ? new Date(p.scheduledAt + TZ * 60000).toISOString().slice(0, 16) : ''}"><span class="muted">Ташкент. Пусто — сразу после подтверждения.</span></div>
      <label class="switch" style="margin-top:8px"><input type="checkbox" id="eRepeat" ${p.allowRepeat ? 'checked' : ''} ${locked ? 'disabled' : ''}> Разрешить повторную публикацию товара</label>
      ${locked ? (p.permalink ? `<p><a class="btn" href="${esc(p.permalink)}" target="_blank" rel="noopener">Открыть в Instagram ↗</a></p>` : '') : `
      <div class="row" style="margin-top:16px">
        <button class="btn ghost" id="eSave">Сохранить</button>
        <button class="btn ghost" id="eTg">📨 На подтверждение в Telegram</button>
        <button class="btn" id="eApprove">✅ Подтвердить ${p.scheduledAt ? 'и запланировать' : 'и опубликовать'}</button>
        <button class="btn danger" id="eReject">Отклонить</button>
      </div>`}
      ${p.format === 'REELS' || p.status === 'manual' ? `<div class="warn" style="margin-top:12px">Reels через API требует публичный видеофайл, а видео из Telegram-канала бот скачать не может. Опубликуйте Reels вручную: скачайте фото/видео, скопируйте подпись.
        <div class="row" style="margin-top:6px">${p.images.map((u, i) => `<a class="btn ghost small" href="${esc(rel(u))}" download>Фото ${i + 1}</a>`).join('')}<button class="btn ghost small" id="eCopy" type="button">Скопировать подпись</button></div></div>` : ''}
    </div>
  </div>`;
  const cap = $('#eCaption');
  const len = () => { $('#capLen').textContent = `${cap.value.length}/2200 · ${(cap.value.match(/#\S+/g) || []).length}/30 хештегов`; };
  len(); cap.addEventListener('input', () => { S.current.caption = cap.value; len(); $('.ig-cap').innerHTML = `<b>${esc(S.state?.instagram?.username || 'zarda')}</b> ${esc(cap.value)}`; });
}

function collectPatch() {
  const p = S.current;
  const when = $('#eWhen').value;
  return {
    caption: $('#eCaption').value, lang: $('#eLang').value, fit: $('#eFit').value, format: $('#eFormat').value,
    images: p.images, allowRepeat: $('#eRepeat').checked,
    scheduledAt: when ? Date.parse(`${when}:00Z`) - TZ * 60000 : null,
  };
}

async function saveCurrent() {
  const { post } = await api('update', { id: S.current.id, patch: collectPatch() });
  S.current = { ...post }; const i = S.posts.findIndex((x) => x.id === post.id); if (i >= 0) S.posts[i] = post;
  return post;
}

$('#editor').addEventListener('change', async (e) => {
  const p = S.current; if (!p) return;
  if (e.target.matches('[data-img]')) {
    const u = e.target.dataset.img;
    p.images = e.target.checked ? [...p.images, u] : p.images.filter((x) => x !== u);
    if (!p.images.length) { p.images = [u]; e.target.checked = true; }
    if (p.images.length < 2 && p.format === 'CAROUSEL') p.format = 'PHOTO';
    S.slide = 0; renderEditor();
  } else if (e.target.id === 'eFit') { p.fit = e.target.value; renderEditor(); }
  else if (e.target.id === 'eFormat') { p.format = e.target.value; renderEditor(); }
  else if (e.target.id === 'eLang') {
    try { const { post } = await api('update', { id: p.id, patch: { lang: e.target.value } }); S.current = post; renderEditor(); } catch (err) { toast(err.message, true); }
  }
});

$('#editor').addEventListener('click', async (e) => {
  const p = S.current; if (!p) return;
  const nav = e.target.closest('[data-slide]');
  if (nav) { S.slide = (S.slide + Number(nav.dataset.slide) + p.images.length) % p.images.length; renderEditor(); return; }
  const v = e.target.closest('[data-var]');
  if (v) {
    const prod = S.products.find((x) => x.id === p.productId);
    const body = p.variants[Number(v.dataset.var)];
    // keep the footer (CTA, links, hashtags) of the current caption
    const foot = p.caption.includes('\n\n🕐') ? p.caption.slice(p.caption.indexOf('\n\n🕐')) : '';
    p.caption = (body.includes('🕐') ? body : `${body}${foot}`); $('#eCaption').value = p.caption; renderEditor(); void prod; return;
  }
  const id = e.target.id;
  try {
    if (id === 'eAi') {
      e.target.disabled = true; e.target.textContent = 'Генерирую…';
      const r = await api('variants', { id: p.id, lang: $('#eLang').value });
      p.variants = r.variants; if (r.error) toast(r.error, true); renderEditor();
    }
    if (id === 'eSave') { await saveCurrent(); toast('Сохранено'); renderEditor(); }
    if (id === 'eTg') { await saveCurrent(); await api('send', { id: p.id }); toast('Отправлено в Telegram с кнопками подтверждения'); await refresh(); openPost(p.id); }
    if (id === 'eCopy') { await navigator.clipboard.writeText(p.caption); toast('Подпись скопирована'); }
    if (id === 'eReject') {
      if (!(await confirmBox('Отклонить пост?', `«${esc(p.productName)}» не будет опубликован.`, 'Отклонить'))) return;
      await api('reject', { id: p.id }); toast('Отклонено'); await refresh(); renderDrafts(); $('#editor').classList.add('hidden');
    }
    if (id === 'eApprove') {
      const post = await saveCurrent();
      const conn = S.state.instagram.connected;
      const html = `<p><b>${esc(post.productName)}</b> · ${FORMAT[post.format]}${post.format === 'CAROUSEL' ? ` (${post.images.length} фото)` : ''} · ${post.lang.toUpperCase()}</p>
        <p>${post.scheduledAt ? `Будет опубликован <b>${fmt(post.scheduledAt)}</b> (Ташкент).` : 'Будет опубликован <b>сейчас</b>.'} В аккаунт: <b>${conn ? '@' + esc(S.state.instagram.username) : 'Instagram не подключён!'}</b></p>
        <pre style="white-space:pre-wrap;background:#faf8f4;padding:8px;border-radius:8px;max-height:200px;overflow:auto;font:12px/1.4 inherit">${esc(post.caption)}</pre>`;
      if (!(await confirmBox('Подтвердите публикацию в Instagram', html, post.scheduledAt ? 'Запланировать' : 'Опубликовать'))) return;
      e.target.disabled = true; e.target.textContent = 'Публикую…';
      const r = await api('approve', { id: p.id, when: post.scheduledAt || 'now' }).catch((err) => ({ error: err.message }));
      if (r.error) toast(r.error, true); else toast(r.published ? 'Опубликовано в Instagram ✓' : `Запланировано на ${fmt(post.scheduledAt)}`);
      await refresh(); openPost(p.id);
    }
  } catch (err) { toast(err.message, true); renderEditor(); }
});

// ---- Автопубликация ----
function renderAuto() {
  const st = S.state; if (!st) return;
  const ig = st.instagram;
  $('#connCard').innerHTML = `<h2>Подключение Instagram</h2>
    ${ig.connected ? `<p>Подключён: <b>@${esc(ig.username)}</b> (${ig.source === 'oauth' ? 'Meta OAuth' : 'токен из Vercel'})${ig.quota?.total ? ` · лимит API: ${ig.quota.used}/${ig.quota.total} публикаций за 24 ч` : ''}${ig.expiresAt ? ` · токен до ${fmt(ig.expiresAt)} (обновляется сам)` : ''}</p>
      <div class="row"><a class="btn ghost small" href="/api/ig?action=connect">Переподключить</a><button class="btn danger small" id="disc">Отключить</button></div>`
    : `<p class="muted">${ig.error ? esc(ig.error) + '<br>' : ''}Нужен профессиональный аккаунт (Business или Creator). Вход через официальную авторизацию Meta — пароль от Instagram сюда не вводится.</p>
      ${st.oauthReady ? '<a class="btn" href="/api/ig?action=connect">Подключить Instagram</a>' : '<div class="warn">Для кнопки подключения добавьте в Vercel IG_APP_ID, IG_APP_SECRET и IG_CONFIG_ID (приложение Meta → сценарий «Instagram API» → API setup with Unified login; Redirect URI: https://zarda.shop/ig/oauth).</div>'}`}`;
  const s = st.settings;
  $('#sAuto').checked = s.auto; $('#sApproval').checked = s.approval; $('#sPerDay').value = s.perDay; $('#sMax').value = s.maxPhotos;
  $('#sLang').value = s.lang; $('#sFit').value = s.fit; $('#sAi').checked = s.ai;
  S.slots = [...s.slots]; renderSlots();
  $('#cronInfo').textContent = st.cron?.at ? `Планировщик запускался: ${fmt(st.cron.at)}` : 'Планировщик ещё не запускался (cron-job.org → /api/ig?action=cron каждые 5 мин)';
  const planned = S.posts.filter((p) => ['pending', 'approved'].includes(p.status) && p.scheduledAt).sort((a, b) => a.scheduledAt - b.scheduledAt);
  $('#planned').innerHTML = planned.length ? `<table><tr><th>Время</th><th>Товар</th><th>Статус</th><th></th></tr>${planned.map((p) => `<tr><td>${fmt(p.scheduledAt)}</td><td>${esc(p.productName)}</td><td><span class="badge b-${p.status}">${esc(S.statuses[p.status])}</span></td><td><button class="btn ghost small" data-open="${p.id}">Открыть</button></td></tr>`).join('')}</table>` : '<p class="muted">Ничего не запланировано.</p>';
}
function renderSlots() {
  $('#slots').innerHTML = S.slots.map((t) => `<span class="badge" style="font-size:14px;padding:6px 10px">${t} <a href="#" data-del="${t}" style="color:var(--err);text-decoration:none">✕</a></span>`).join('') || '<span class="muted">Нет времени — добавьте хотя бы одно.</span>';
}
$('#slots').addEventListener('click', (e) => { const a = e.target.closest('[data-del]'); if (a) { e.preventDefault(); S.slots = S.slots.filter((t) => t !== a.dataset.del); renderSlots(); } });
$('#addSlot').addEventListener('click', () => { const v = $('#newSlot').value; if (v && !S.slots.includes(v)) { S.slots = [...S.slots, v].sort(); renderSlots(); } });
$('#planned').addEventListener('click', (e) => { const b = e.target.closest('[data-open]'); if (b) { tab('prepare'); openPost(b.dataset.open); } });
$('#connCard').addEventListener('click', async (e) => {
  if (e.target.id !== 'disc') return;
  if (!(await confirmBox('Отключить Instagram?', 'Сохранённый токен будет удалён. Публикации остановятся до повторного подключения.', 'Отключить'))) return;
  try { await api('disconnect', {}); toast('Отключено'); await refresh(); renderAuto(); } catch (err) { toast(err.message, true); }
});
$('#settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const settings = { auto: $('#sAuto').checked, approval: $('#sApproval').checked, perDay: Number($('#sPerDay').value), maxPhotos: Number($('#sMax').value), lang: $('#sLang').value, fit: $('#sFit').value, ai: $('#sAi').checked, slots: S.slots };
  if (settings.auto && !settings.approval && !(await confirmBox('Публикация без подтверждения', 'Посты будут выходить по расписанию <b>без вашей проверки</b>. Включайте это только после успешных тестов.', 'Включить'))) return;
  try { await api('settings', { settings }); toast('Настройки сохранены'); await refresh(); renderAuto(); } catch (err) { toast(err.message, true); }
});

// ---- История ----
function renderHistory() {
  const f = $('#hState').value;
  const list = S.posts.filter((p) => !f || p.status === f);
  $('#hTable').innerHTML = `<tr><th>Товар</th><th>Статус</th><th>Формат</th><th>Создан</th><th>Запланирован</th><th>Опубликован</th><th>Instagram</th><th>Ошибка</th></tr>` + list.map((p) => `
    <tr><td><a href="#" data-open="${p.id}">${esc(p.productName)}</a><div class="muted">${esc(p.productId)} · ${esc(p.source || '')}</div></td>
    <td><span class="badge b-${p.status}">${esc(S.statuses[p.status])}</span></td><td>${FORMAT[p.format]} · ${p.lang.toUpperCase()}</td>
    <td>${fmt(p.createdAt)}</td><td>${fmt(p.scheduledAt)}</td><td>${fmt(p.publishedAt)}</td>
    <td>${p.permalink ? `<a href="${esc(p.permalink)}" target="_blank" rel="noopener">открыть ↗</a>` : p.igMediaId ? esc(p.igMediaId) : '—'}</td>
    <td style="color:var(--err)">${esc(p.error || '')}</td></tr>`).join('');
}
$('#hState').addEventListener('input', renderHistory);
$('#hTable').addEventListener('click', (e) => { const a = e.target.closest('[data-open]'); if (a) { e.preventDefault(); tab('prepare'); openPost(a.dataset.open); } });

// ---- Аналитика ----
async function loadAnalytics() {
  try {
    const { stats, ai } = await api('analytics');
    const t = stats.totals;
    $('#kpi').innerHTML = `<div><b>${t.published}</b>опубликовано</div><div><b>${t.withInsights}</b>со статистикой</div><div><b>${t.clicks}</b>переходов на сайт</div><div><b>${t.failed}</b>ошибок</div>`;
    $('#aNote').textContent = stats.note;
    const cat = Object.fromEntries(S.products.map((p) => [p.category, p.categoryName]));
    $('#aCat').innerHTML = `<tr><th>Категория</th><th>Постов</th><th>Ср. охват</th><th>Ср. взаимодействий</th><th>Переходы</th><th>CTR</th></tr>` + Object.entries(stats.byCategory).map(([k, v]) => `<tr><td>${esc(cat[k] || k)}</td><td>${v.posts}</td><td>${v.avgReach ?? '—'}</td><td>${v.avgInteractions ?? '—'}</td><td>${v.clicks}</td><td>${v.ctr != null ? v.ctr + '%' : '—'}</td></tr>`).join('');
    const hours = Object.entries(stats.byHour); const max = Math.max(1, ...hours.map(([, v]) => v.avgReach || 0));
    $('#aHours').innerHTML = hours.length ? hours.map(([h, v]) => `<div class="row" style="margin-bottom:6px"><span style="width:50px">${String(h).padStart(2, '0')}:00</span><div class="bar" style="width:${Math.round((v.avgReach || 0) / max * 60)}%"></div><span class="muted">${v.avgReach ?? '—'} охват · ${v.posts} пост.</span></div>`).join('')
      + (stats.bestHours.length ? `<p>Лучшее время по данным: <b>${stats.bestHours.map((b) => b.hour).join(', ')}</b></p>` : '<p class="muted">Для рекомендации времени нужно минимум 2 поста в одном часе со статистикой.</p>')
      : '<p class="muted">Пока нет опубликованных постов.</p>';
    $('#aRows').innerHTML = `<tr><th>Пост</th><th>Охват</th><th>Просмотры</th><th>Лайки</th><th>Комм.</th><th>Сохр.</th><th>Репосты</th><th>Переходы</th><th>CTR</th></tr>` + stats.rows.map((r) => `<tr><td>${r.permalink ? `<a href="${esc(r.permalink)}" target="_blank" rel="noopener">${esc(r.product)}</a>` : esc(r.product)}<div class="muted">${fmt(r.publishedAt)}</div></td><td>${r.reach ?? '—'}</td><td>${r.views ?? '—'}</td><td>${r.likes ?? '—'}</td><td>${r.comments ?? '—'}</td><td>${r.saved ?? '—'}</td><td>${r.shares ?? '—'}</td><td>${r.clicks}</td><td>${r.ctr != null ? r.ctr + '%' : '—'}</td></tr>`).join('');
    renderAi(ai);
  } catch (err) { toast(err.message, true); }
}
function renderAi(ai) {
  if (!ai) { $('#aiOut').innerHTML = `<p class="muted">${S.state?.ai ? 'Нажмите «Обновить анализ».' : 'AI не подключён (ANTHROPIC_API_KEY).'}</p>`; return; }
  if (ai.error) { $('#aiOut').innerHTML = `<p style="color:var(--err)">${esc(ai.error)}</p>`; return; }
  $('#aiOut').innerHTML = `<p>${esc(ai.summary)}</p>${ai.bestCategories?.length ? `<p><b>Категории:</b> ${ai.bestCategories.map(esc).join(', ')}</p>` : ''}${ai.bestTimes?.length ? `<p><b>Время:</b> ${ai.bestTimes.map(esc).join(', ')}</p>` : ''}<ul>${(ai.suggestions || []).map((s) => `<li>${esc(s)}</li>`).join('')}</ul>${ai.at ? `<p class="muted">Анализ от ${fmt(ai.at)}</p>` : ''}`;
}
$('#aiBtn').addEventListener('click', async (e) => {
  e.target.disabled = true; e.target.textContent = 'Анализирую…';
  try { const r = await api('ai_report', {}); renderAi({ ...r, at: Date.now() }); } catch (err) { renderAi({ error: err.message }); }
  e.target.disabled = false; e.target.textContent = 'Обновить анализ';
});

// ---- Журнал ----
async function loadLog() {
  try {
    const { log } = await api('log');
    $('#logTable').innerHTML = '<tr><th>Время</th><th>Событие</th><th>Кто</th><th>Описание</th></tr>' + log.map((l) => `<tr><td style="white-space:nowrap">${fmt(l.at)}</td><td>${esc(l.type)}</td><td>${esc(l.by || '')}</td><td>${esc(l.text)}</td></tr>`).join('');
  } catch (err) { toast(err.message, true); }
}

// ---- start ----
async function boot() {
  try {
    await refresh();
    $('#loginView').classList.add('hidden'); $('#app').classList.remove('hidden');
    const h = location.hash;
    if (h.startsWith('#post=')) { tab('prepare'); openPost(decodeURIComponent(h.slice(6))); }
    else if (h === '#connected') { toast('Instagram подключён ✓'); tab('auto'); }
    else if (h === '#orders') tab('orders');
    else if (h.startsWith('#err=')) { toast(decodeURIComponent(h.slice(5)), true); tab('auto'); }
    if (h) history.replaceState(null, '', '/admin');
  } catch (err) { if (err.message !== 'Нужен вход') toast(err.message, true); }
}
boot();


// ---- site orders: status the customer sees at zarda.shop/order ----
const O = { list: [], statuses: [] };
const money = (n) => `${new Intl.NumberFormat('ru-RU').format(n || 0).replace(/ /g, ' ')} сум`;
const sLabel = (id) => { const s = O.statuses.find((x) => x.id === id); return s ? `${s.emoji} ${s.ru}` : id; };

async function loadOrders() {
  try {
    const r = await api('orders');
    O.list = r.orders; O.statuses = r.statuses;
    const sel = $('#oState'); const cur = sel.value;
    sel.innerHTML = '<option value="">Все статусы</option>' + O.statuses.map((s) => `<option value="${s.id}">${esc(`${s.emoji} ${s.ru}`)}</option>`).join('');
    sel.value = cur;
    renderOrders();
  } catch (e) { if (e.message !== 'Нужен вход') toast(e.message, true); }
}

function renderOrders() {
  const q = $('#oSearch').value.trim().toLowerCase();
  const st = $('#oState').value;
  const list = O.list.filter((o) => (!st || o.status === st)
    && (!q || `${o.id} ${o.customer?.name} ${o.customer?.phone} ${o.customer?.city}`.toLowerCase().includes(q)));
  $('#oCount').textContent = `(${list.length}${list.length !== O.list.length ? ` из ${O.list.length}` : ''})`;
  if (!O.list.length) { $('#oList').innerHTML = '<div class="card muted">Пока нет заказов с сайта. Новые заказы появятся здесь сразу после оформления.</div>'; return; }
  $('#oList').innerHTML = list.map((o) => `
    <div class="card" data-order="${esc(o.id)}">
      <div class="order">
        <div>
          <div class="row" style="justify-content:space-between">
            <b>№ ${esc(o.id)}</b>
            <span class="badge o-${esc(o.status)}">${esc(sLabel(o.status))}</span>
          </div>
          <div class="muted">${fmt(o.createdAt)} · ${esc(o.customer?.name)} · ${esc(o.customer?.phone)} · ${esc(o.customer?.city)}</div>
          <div class="muted">${esc(o.customer?.address)}${o.customer?.comment ? ` · 💬 ${esc(o.customer.comment)}` : ''}</div>
          <ul>${o.items.map((i) => `<li>${esc(i.name)} — ${esc(i.size)}, ${esc(i.color)} × ${i.qty} = ${money(i.total)}</li>`).join('')}</ul>
          <div style="margin-top:6px"><b>${money(o.total)}</b> <span class="muted">(без доставки)</span></div>
          <div class="muted" style="margin-top:6px">История: ${o.history.map((h) => `${esc(sLabel(h.s))} ${fmt(h.at)}`).join(' → ')}</div>
        </div>
        <div>
          <label class="muted">Статус</label>
          <select data-o="status" style="width:100%;margin:4px 0 10px">${O.statuses.map((s) => `<option value="${s.id}"${s.id === o.status ? ' selected' : ''}>${esc(`${s.emoji} ${s.ru}`)}</option>`).join('')}</select>
          <label class="muted">Комментарий для покупателя</label>
          <textarea data-o="note" maxlength="500" placeholder="Например: трек-номер, дата доставки" style="margin-top:4px">${esc(o.note || '')}</textarea>
          <div class="row" style="margin-top:8px">
            <button class="btn small" data-o="save" type="button">Сохранить</button>
            <button class="btn ghost small" data-o="copy" type="button">Скопировать ссылку</button>
            <a class="btn ghost small" href="${esc(rel(o.link))}" target="_blank" rel="noopener">Открыть</a>
          </div>
        </div>
      </div>
    </div>`).join('');
}

$('#oSearch').addEventListener('input', renderOrders);
$('#oState').addEventListener('change', renderOrders);
$('#oReload').addEventListener('click', loadOrders);
$('#oList').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-o]'); if (!b) return;
  const card = b.closest('[data-order]'); const id = card.dataset.order;
  const o = O.list.find((x) => x.id === id); if (!o) return;
  if (b.dataset.o === 'copy') {
    try { await navigator.clipboard.writeText(o.link); toast('Ссылка скопирована — отправьте её покупателю'); } catch { prompt('Ссылка для покупателя:', o.link); }
    return;
  }
  const status = $('[data-o="status"]', card).value;
  const note = $('[data-o="note"]', card).value;
  b.disabled = true;
  try {
    const r = await api('order_status', { id, status, note });
    Object.assign(o, r.order);
    renderOrders();
    toast(`Сохранено: ${sLabel(r.order.status)}`);
  } catch (err) { toast(err.message, true); b.disabled = false; }
});
