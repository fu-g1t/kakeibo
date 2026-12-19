// Siri 受け箱（Google Apps Script）から、たまった入力を取り込む。
import * as db from './db.js';
import { parseSpoken } from './voice.js';

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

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
      if (it.data && it.data.type === 'pay') {
        // Apple Pay の支払い（ショートカットの「ウォレット」オートメーションから）
        const amount = Math.round(Number(it.data.amount)) || 0;
        if (amount > 0) {
          const cat = categories.find((c) => c.name === it.data.category);
          const old = await db.get('expenses', `pay_${it.id}`);
          if (!old) {
            await db.put('expenses', {
              id: `pay_${it.id}`,
              date: ymd(when),
              amount,
              store: String(it.data.merchant || ''),
              memo: '',
              category: cat ? cat.id : fallback.id,
              uncategorized: !cat,
              card: String(it.data.card || ''),
              source: 'pay',
              createdAt: when.toISOString(),
            });
          }
          added++;
          continue;
        }
      }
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
    // 店名ルールを取り直して、未分類の支払いに当てはめる（取り込んだ後にメニューで選んだ分など）
    try {
      await refreshRules(cfg);
      await applyRules(categories);
    } catch (err) {
      console.warn('rules', err);
    }
    await setConfig({ lastSync: new Date().toISOString(), lastError: null });
    return { added, pending: items.length - added };
  } catch (err) {
    await setConfig({ lastError: err.message || String(err) });
    throw err;
  }
}

// ---- Apple Pay の店名ルール（お店 → 費目の名前）。本体はスプレッドシートの「店名ルール」シート ----

export const normStore = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

export async function getRules() {
  return (await db.get('meta', 'payRules'))?.value || [];
}

async function saveRules(rules) {
  if (Array.isArray(rules)) await db.put('meta', { key: 'payRules', value: rules });
}

// スクリプトが古い（店名ルールに未対応）ときは何もしない
export async function refreshRules(cfg) {
  cfg = cfg || (await getConfig());
  if (!cfg.url || !cfg.key || !navigator.onLine) return getRules();
  const data = await call(cfg, { action: 'rules' });
  if (Array.isArray(data.rules)) await saveRules(data.rules);
  return getRules();
}

/** お店の費目を決める（categoryName が空ならルールを消す） */
export async function setRule(merchant, categoryName) {
  const cfg = await getConfig();
  if (!cfg.url || !cfg.key) throw new Error('受け箱のURLが設定されていません');
  const data = await call(cfg, { action: 'setRule', merchant, category: categoryName || '' });
  if (!Array.isArray(data.rules)) throw new Error('スクリプトが古いようです。手順書のとおり差し替えてください');
  await saveRules(data.rules);
}

/** 未分類の Apple Pay の支払いに、店名ルールを当てはめる。当てはめた件数を返す */
export async function applyRules(categories) {
  const rules = await getRules();
  if (!rules.length) return 0;
  const byStore = new Map(rules.map((r) => [normStore(r.merchant), r.category]));
  let n = 0;
  for (const x of await db.getAll('expenses')) {
    if (!x.uncategorized) continue;
    const name = byStore.get(normStore(x.store));
    const cat = name && categories.find((c) => c.name === name);
    if (!cat) continue;
    await db.put('expenses', { ...x, category: cat.id, uncategorized: false });
    n++;
  }
  return n;
}
