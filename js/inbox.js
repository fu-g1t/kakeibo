// Siri 受け箱（Google Apps Script）から、たまった入力を取り込む。
import * as db from './db.js';
import { parseSpoken } from './voice.js';

export async function getConfig() {
  const c = (await db.get('meta', 'siri'))?.value || {};
  return { url: c.url || '', key: c.key || '', lastSync: c.lastSync || null, lastError: c.lastError || null };
}

export async function setConfig(patch) {
  const cur = await getConfig();
  await db.put('meta', { key: 'siri', value: { ...cur, ...patch } });
}

export function newKey() {
  // 見間違えやすい文字（0/o, 1/l/i, x）は使わない
  const chars = 'abcdefghjkmnpqrstuvwyz23456789';
  const a = new Uint8Array(20);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => chars[b % chars.length]).join('');
}

async function call(cfg, params) {
  const u = new URL(cfg.url);
  u.searchParams.set('key', cfg.key);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const res = await fetch(u.href, { method: 'GET', redirect: 'follow', cache: 'no-store' });
  if (!res.ok) throw new Error(`受け箱に接続できませんでした（${res.status}）`);
  const data = await res.json();
  if (!data.ok) throw new Error(data.error === 'bad key' ? '合言葉がスクリプトと一致しません' : '受け箱でエラーが起きました');
  return data;
}

// 金額が分からなかった入力は「要確認」に置き、ホームで直してもらう
export async function getPending() {
  return (await db.get('meta', 'siriPending'))?.value || [];
}

export async function setPending(list) {
  await db.put('meta', { key: 'siriPending', value: list });
}

/**
 * 受け箱の中身を取り込む。
 * @returns {{added:number, pending:number}|null} 設定がない・オフラインなら null
 */
export async function syncInbox(categories) {
  const cfg = await getConfig();
  if (!cfg.url || !cfg.key || !navigator.onLine) return null;
  try {
    const { items } = await call(cfg, { action: 'list' });
    let added = 0;
    const pending = await getPending();
    const fallback = categories.find((c) => c.name === 'その他') || categories[0];
    for (const it of items) {
      const at = new Date(it.at);
      const when = Number.isNaN(at.getTime()) ? new Date() : at;
      const p = parseSpoken(it.text, categories, when);
      if (p.amount) {
        // id を受け箱の id から作るので、二重に取り込んでも重複しない
        await db.put('expenses', {
          id: `siri_${it.id}`,
          date: p.date,
          amount: p.amount,
          store: '',
          memo: p.memo,
          category: p.category || fallback.id,
          source: 'siri',
          spoken: it.text,
          createdAt: when.toISOString(),
        });
        added++;
      } else if (!pending.some((x) => x.id === it.id)) {
        pending.push({ id: it.id, text: it.text, at: when.toISOString(), date: p.date, category: p.category, memo: p.memo });
      }
    }
    await setPending(pending);
    if (items.length) await call(cfg, { action: 'ack', ids: items.map((i) => i.id).join(',') });
    await setConfig({ lastSync: new Date().toISOString(), lastError: null });
    return { added, pending: items.length - added };
  } catch (err) {
    await setConfig({ lastError: err.message || String(err) });
    throw err;
  }
}
