// Server-only: Instagram content for one product — photos (4:5 for the feed) and captions (RU / UZ).
//
// Rules (from the owner):
//   • No price in Instagram captions — «Цены — в нашем Telegram-канале» instead.
//   • Photos stay as they are: no recolouring, no added logos, no text burned in; only fitted to 4:5.
//   • Only facts from the catalog. AI variants (Claude) get the facts and are checked: anything that looks
//     like a price is rejected; the CTA / links / hashtags footer is always added by code, not by the AI.
import { STORE } from './igcatalog.js';

// ---- photos -------------------------------------------------------------------------
// Instagram accepts JPEG with aspect 4:5 … 1.91:1. Shop photos are 3:4, so they are fitted to 1080×1350 (4:5)
// by the wsrv.nl image proxy (free, no key, only sees public photos). It only resizes / crops — never edits content.
//   cover   → fills the frame, trims ~6% top/bottom, keeps the interesting part (attention)
//   contain → whole photo, light shop-coloured margins left and right
export function igImageUrl(src, fit = 'cover') {
  const u = String(src).replace(/^https?:\/\//, '');
  const common = `url=${encodeURIComponent(u)}&w=1080&h=1350&output=jpg&q=90`;
  return fit === 'contain'
    ? `https://wsrv.nl/?${common}&fit=contain&cbg=f4f1ec`
    : `https://wsrv.nl/?${common}&fit=cover&a=attention`;
}

/** First photo is the main one in the shop (the owner orders them so) → it opens the post. */
export function pickImages(product, max = 6) {
  return product.images.slice(0, Math.max(1, Math.min(10, max)));
}

export function formatFor(images, wanted) {
  if (wanted === 'REELS') return 'REELS';
  if (wanted === 'PHOTO' || images.length < 2) return 'PHOTO';
  return 'CAROUSEL';
}

// ---- captions -----------------------------------------------------------------------
const HASHTAGS = {
  base: { ru: ['#zarda', '#zardashop', '#мужскаяодежда', '#мужскойстиль', '#одеждаташкент', '#ташкент', '#узбекистан'],
          uz: ['#zarda', '#zardashop', '#erkaklarkiyimi', '#erkaklaruslubi', '#toshkent', '#oʻzbekiston', '#kiyimlar'] },
  // category: general tags only; the item itself is tagged by the words of its name (ITEM_TAGS below)
  outerwear: { ru: ['#верхняяодежда'], uz: ['#ustkiyim'] },
  vests: { ru: ['#безрукавка', '#жилет'], uz: ['#nimcha', '#jilet'] },
  knitwear: { ru: ['#трикотаж'], uz: ['#trikotaj'] },
  trousers: { ru: ['#брюки'], uz: ['#shim'] },
  tops: { ru: ['#футболка', '#рубашка'], uz: ['#futbolka', '#koʻylak'] },
  shoes: { ru: ['#обувь', '#кроссовки'], uz: ['#poyabzal', '#krossovka'] },
  accessories: { ru: ['#аксессуары'], uz: ['#aksessuarlar'] },
  winter: { ru: ['#зимняяодежда', '#зима2026'], uz: ['#qishkikiyim'] },
};

// Name word → tags, so a wool blazer is not tagged #пуховик.
const ITEM_TAGS = [
  [/пуховик/i, ['#пуховик'], ['#puxovik']],
  [/бомбер/i, ['#бомбер'], ['#bomber']],
  [/куртк/i, ['#куртка'], ['#kurtka']],
  [/ветровк/i, ['#ветровка'], ['#vetrovka']],
  [/пальто/i, ['#пальто'], ['#palto']],
  [/(^|\s)жакет|пиджак|блейзер/i, ['#жакет', '#пиджак'], ['#pidjak']],
  [/джакет/i, ['#джакет', '#куртка'], ['#kurtka']],
  [/зипк/i, ['#зипка'], ['#zipka']],
  [/полузамок/i, ['#полузамок'], ['#yarimzamok']],
  [/лонгслив/i, ['#лонгслив'], ['#longsliv']],
  [/рубашк|овершот/i, ['#рубашка'], ['#koʻylak']],
  [/кардиган/i, ['#кардиган'], ['#kardigan']],
  [/свитер|джемпер|пуловер/i, ['#свитер'], ['#sviter']],
  [/водолазк/i, ['#водолазка'], ['#vodolazka']],
  [/худи|толстовк|свитшот/i, ['#худи'], ['#hudi']],
  [/(^|\s)поло(\s|$)/i, ['#поло'], ['#polo']],
  [/джинс/i, ['#джинсы'], ['#jinsi']],
  [/брюк|штан/i, ['#брюки'], ['#shim']],
  [/безрукавк|жилет/i, ['#безрукавка'], ['#nimcha']],
];

export function hashtags(product, lang = 'ru') {
  const l = lang === 'uz' ? 'uz' : 'ru';
  const item = ITEM_TAGS.filter(([re]) => re.test(product.name || '')).flatMap(([, ru, uz]) => (l === 'uz' ? uz : ru));
  const tags = [...HASHTAGS.base[l], ...item, ...(HASHTAGS[product.category]?.[l] || []), ...(product.winter ? HASHTAGS.winter[l] : [])];
  return [...new Set(tags)].slice(0, 15).join(' ');
}

/** Footer added to every caption: CTA, where prices are, link, hashtags. */
export function footer(product, lang = 'ru') {
  if (lang === 'uz') {
    return [
      `🕐 Buyurtma asosida: ${STORE.preorderTime.replace('рабочих дней', 'ish kuni')}, butun Oʻzbekiston boʻylab yetkazib beramiz.`,
      `💰 Narxlar — Telegram kanalimizda: t.me/${STORE.channel}`,
      `✍️ Buyurtma: Telegram @${STORE.telegram} yoki saytda`,
      `🔗 ${product.goUrl}`,
      '',
      hashtags(product, 'uz'),
    ].join('\n');
  }
  return [
    `🕐 Под заказ: ${STORE.preorderTime}, доставка по всему Узбекистану.`,
    `💰 Цены — в нашем Telegram-канале: t.me/${STORE.channel}`,
    `✍️ Заказ: @${STORE.telegram} в Telegram или на сайте`,
    `🔗 ${product.goUrl}`,
    '',
    hashtags(product, 'ru'),
  ].join('\n');
}

function shorten(text, max = 420) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '));
  return end > 120 ? cut.slice(0, end + 1) : `${cut.replace(/\s+\S*$/, '')}…`;
}

/** Caption body from catalog facts only (no AI). */
export function templateBody(product, lang = 'ru') {
  const uz = lang === 'uz';
  const name = uz ? (product.nameUz || product.name) : product.name;
  const desc = uz ? (product.descriptionUz || '') : product.description;
  const details = (uz ? product.detailsUz : product.details).slice(0, 3);
  const colors = (uz ? product.colorsUz : product.colors).filter((c) => !/как на фото|suratdagidek/i.test(c));
  const lines = [`${product.isNew ? (uz ? '🆕 ' : '🆕 ') : ''}${name}`];
  if (desc) lines.push('', shorten(desc));
  const facts = [];
  if (colors.length) facts.push(`🎨 ${uz ? 'Ranglar' : 'Цвета'}: ${colors.join(' / ').toLowerCase()}`);
  if (product.sizeRange) facts.push(`📏 ${uz ? 'Oʻlchamlar' : 'Размеры'}: ${product.sizeRange}`);
  details.forEach((d) => facts.push(`🧵 ${d}`));
  if (facts.length) lines.push('', ...facts);
  return lines.join('\n');
}

export function buildCaption(body, product, lang = 'ru') {
  return `${String(body).trim()}\n\n${footer(product, lang)}`.slice(0, 2200);
}

/** True when a text looks like it contains a price — such captions are refused (owner: no prices in Instagram). */
export function hasPrice(text) {
  return /(\d{2,3}[\s.,  ]?\d{3}(?!\d))|(\bсум\b|\bso['ʻ’]?m\b|\buzs\b|\$\s?\d|\d\s?\$|тыс\.?\s*сум)/i.test(String(text));
}

// ---- AI variants (Claude) -----------------------------------------------------------
const DEFAULT_MODEL = 'claude-opus-5-5';
let client = null;
export const aiReady = () => !!process.env.ANTHROPIC_API_KEY;

async function getClient() {
  if (!client) {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    client = new Anthropic({ timeout: 40_000, maxRetries: 1 });
  }
  return client;
}

function facts(product, lang) {
  const uz = lang === 'uz';
  return [
    `Название: ${product.name}${product.nameUz ? ` (узб.: ${product.nameUz})` : ''}`,
    `Категория: ${product.categoryName}`,
    `Описание: ${product.description || '—'}`,
    uz && product.descriptionUz ? `Описание на узбекском: ${product.descriptionUz}` : '',
    `Детали: ${product.details.join('; ') || '—'}`,
    `Цвета: ${product.colors.join(', ') || '—'}`,
    `Размеры: ${product.sizeRange || '—'}`,
    `Новинка: ${product.isNew ? 'да' : 'нет'}; зимняя коллекция: ${product.winter ? 'да' : 'нет'}`,
  ].filter(Boolean).join('\n');
}

const SYSTEM = `Ты — SMM-копирайтер мужского магазина одежды MAVIEN (Узбекистан, Ташкент). Пишешь подписи к постам в Instagram.

Строгие правила:
- Используй ТОЛЬКО факты из карточки товара. Не придумывай ткань, состав, страну, бренд, свойства, отзывы, скидки, акции, сроки или наличие.
- НЕ указывай цену и любые суммы — цены публикуются только в Telegram-канале.
- Не пиши ссылки, @-упоминания, хештеги и призыв «где заказать» — их добавит система в конце подписи.
- Язык: русский (lang=ru) или узбекский латиницей (lang=uz), естественный разговорный стиль для Узбекистана.
- Каждый вариант: цепляющая первая строка (до 80 символов), 2–4 коротких абзаца, эмодзи умеренно (не больше 4), до 600 символов.
- Варианты должны отличаться подачей: 1) образ/стиль, 2) практичность и комфорт, 3) короткий и дерзкий.
- Если указаны цвета и размеры — упомяни их естественно.`;

/** Up to 3 caption bodies by Claude. Returns {variants:[…], error?}. Never throws. */
export async function aiVariants(product, lang = 'ru') {
  if (!aiReady()) return { variants: [], error: 'AI не подключён (нет ANTHROPIC_API_KEY в Vercel)' };
  try {
    const anthropic = await getClient();
    const response = await anthropic.beta.messages.create({
      model: process.env.ANTHROPIC_MODEL || DEFAULT_MODEL,
      max_tokens: 6000,
      output_config: {
        effort: 'low',
        format: {
          type: 'json_schema',
          schema: {
            type: 'object',
            properties: { variants: { type: 'array', items: { type: 'string' } } },
            required: ['variants'],
            additionalProperties: false,
          },
        },
      },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: SYSTEM,
      messages: [{ role: 'user', content: `lang=${lang}\nНапиши 3 варианта подписи.\n\nКарточка товара:\n${facts(product, lang)}` }],
    });
    if (response.stop_reason === 'refusal') return { variants: [], error: 'модель отказалась отвечать' };
    const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    const parsed = JSON.parse(text);
    const clean = (parsed.variants || []).map((v) => String(v).trim())
      .filter((v) => v.length > 20 && !hasPrice(v) && !/https?:|t\.me\/|@\w|#\S/.test(v))
      .slice(0, 3);
    return { variants: clean, error: clean.length ? undefined : 'AI вернул варианты с ценой/ссылками — отброшены' };
  } catch (e) {
    console.error('ig ai error:', e?.status || '', e?.message || e);
    return { variants: [], error: `AI недоступен: ${e?.message || e}` };
  }
}

const ANALYST = `Ты — аналитик Instagram мужского магазина одежды MAVIEN (Узбекистан). Тебе дают агрегированную статистику постов.
Правила:
- Выводы только из данных. Если данных мало (меньше 5 постов в группе) — прямо скажи, что выводы предварительные.
- НЕ делай выводов о продажах по лайкам, охватам или просмотрам. О спросе можно судить только по переходам на сайт (clicks) и заказам, если они даны; иначе говори «интерес», а не «продажи».
- Пиши по-русски, кратко, конкретно, без воды.`;

/** AI recommendations from aggregated stats. Returns {summary, bestCategories, bestTimes, suggestions} or {error}. */
export async function aiReport(stats) {
  if (!aiReady()) return { error: 'AI не подключён (нет ANTHROPIC_API_KEY в Vercel)' };
  try {
    const anthropic = await getClient();
    const response = await anthropic.beta.messages.create({
      model: process.env.ANTHROPIC_MODEL || DEFAULT_MODEL,
      max_tokens: 8000,
      output_config: {
        effort: 'medium',
        format: {
          type: 'json_schema',
          schema: {
            type: 'object',
            properties: {
              summary: { type: 'string' },
              bestCategories: { type: 'array', items: { type: 'string' } },
              bestTimes: { type: 'array', items: { type: 'string' } },
              suggestions: { type: 'array', items: { type: 'string' } },
            },
            required: ['summary', 'bestCategories', 'bestTimes', 'suggestions'],
            additionalProperties: false,
          },
        },
      },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: ANALYST,
      messages: [{ role: 'user', content: `Статистика (JSON):\n${JSON.stringify(stats)}` }],
    });
    if (response.stop_reason === 'refusal') return { error: 'модель отказалась отвечать' };
    return JSON.parse(response.content.filter((b) => b.type === 'text').map((b) => b.text).join(''));
  } catch (e) {
    return { error: `AI недоступен: ${e?.message || e}` };
  }
}
