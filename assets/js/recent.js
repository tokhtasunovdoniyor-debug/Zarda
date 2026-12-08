// «Вы недавно смотрели» — products this visitor opened, remembered in this browser only (localStorage).
import { PRODUCTS } from '/data/products.js';

const KEY = 'zarda_recent';
const MAX = 12;

function read() {
  try { const v = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; }
  catch { return []; }
}

export function rememberView(id) {
  try { localStorage.setItem(KEY, JSON.stringify([id, ...read().filter((x) => x !== id)].slice(0, MAX))); } catch { /* storage blocked */ }
}

/** Recently viewed products that still exist and can be ordered, newest first. */
export function recentProducts({ exclude = [], limit = 8 } = {}) {
  const byId = new Map(PRODUCTS.map((p) => [p.id, p]));
  return read().filter((id) => !exclude.includes(id)).map((id) => byId.get(id)).filter((p) => p && p.available !== false).slice(0, limit);
}
