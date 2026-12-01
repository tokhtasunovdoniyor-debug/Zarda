// Server-only: the shop's products in one shape for the Instagram system.
// Source of truth = data/products.js (hand-entered) + products synced from the Telegram channel (Redis).
// Nothing is invented: every field comes from the catalog; missing data stays empty.
import { PRODUCTS, CATEGORIES, STORE, loadDynamicProducts, isInStock, sizesOf } from '../data/products.js';
import { UZ_PRODUCTS, UZ_CATEGORIES, UZ_COLORS, UZ_WORDS } from '../data/products.uz.js';
import { SITE } from './igapi.js';

const CAT = Object.fromEntries(CATEGORIES.map((c) => [c.id, c.name]));
export const abs = (src) => (/^https?:\/\//.test(src) ? src : `${SITE}/${String(src).replace(/^\//, '')}`);
const SIZE_RANK = { XS: 0, S: 1, M: 2, L: 3, XL: 4, '2XL': 5, XXL: 5, '3XL': 6, XXXL: 6, '4XL': 7, '5XL': 8 };
const rank = (s) => SIZE_RANK[s] ?? -1;

function sizeRange(sizes) {
  if (!sizes.length) return '';
  const sorted = [...sizes].sort((a, b) => rank(a) - rank(b));
  const idx = sorted.map(rank);
  const contiguous = sorted.length > 2 && idx.every((v, i) => v >= 0 && (i === 0 || v === idx[i - 1] + 1));
  return contiguous ? `${sorted[0]}–${sorted[sorted.length - 1]}` : sorted.join(', ');
}

function uzName(p) {
  if (UZ_PRODUCTS[p.id]?.name) return UZ_PRODUCTS[p.id].name;
  return UZ_WORDS[p.name] || null; // synced single-word names; otherwise no Uzbek name
}

export function normalize(p) {
  const sizes = sizesOf(p).filter((s) => Number(p.stock?.[s] || 0) > 0);
  const colors = (p.colors || []).map((c) => c.name).filter(Boolean);
  const uz = UZ_PRODUCTS[p.id] || {};
  return {
    id: p.id,
    name: p.name,
    nameUz: uzName(p),
    price: p.price ?? null,                 // kept for the panel; captions do NOT show it (owner's choice)
    currency: STORE.currency,
    description: p.description || '',
    descriptionUz: uz.description || '',
    details: p.details || [],
    detailsUz: uz.details || [],
    category: p.category,
    categoryName: CAT[p.category] || p.category,
    categoryUz: UZ_CATEGORIES[p.category] || '',
    sizes,
    sizeRange: sizeRange(sizes),
    colors,
    colorsUz: colors.map((c) => UZ_COLORS[c] || c),
    images: (p.images || []).map(abs),
    imagesRel: p.images || [],
    video: !!p.video,                       // channel post with video (Reels need manual publishing, see README)
    url: `${SITE}/product?id=${encodeURIComponent(p.id)}`,
    goUrl: `zarda.shop/go/${p.id}`,
    inStock: isInStock(p),
    available: p.available !== false,
    preorder: !!p.preorder,
    isNew: !!p.isNew,
    featured: !!p.featured,
    winter: !!p.winter,
    source: p.source || 'site',
    post: p.post || null,
  };
}

/** All products (current, incl. synced from Telegram), normalized. */
export async function loadCatalog() {
  await loadDynamicProducts();
  return PRODUCTS.map(normalize);
}

export async function findProduct(id) {
  return (await loadCatalog()).find((p) => p.id === id) || null;
}

export { STORE };
