// 全データの控えを、Siri連携と同じ Google スプレッドシート（Apps Script）に送る・取り出す。
import * as db from './db.js';
import { getConfig } from './inbox.js';

const DAY = 24 * 60 * 60 * 1000;
const INTERVAL = 20 * 60 * 60 * 1000; // 自動バックアップは前回から20時間以上たってから

export async function getStatus() {
  return (await db.get('meta', 'backup'))?.value || {};
}

async function setStatus(patch) {
  const cur = await getStatus();
  await db.put('meta', { key: 'backup', value: { ...cur, ...patch } });
}

async function digest(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

// 中身が変わったかどうかは、支出・カテゴリ・定期支出だけで判断する
async function contentHash() {
  const parts = {};
  for (const s of ['expenses', 'categories', 'recurring']) {
    parts[s] = (await db.getAll(s)).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }
  return digest(JSON.stringify(parts));
}

function ready(cfg) {
  return Boolean(cfg.url && cfg.key);
}

export async function backupNow() {
  const cfg = await getConfig();
  if (!ready(cfg)) throw new Error('先にSiri連携の受け箱URLと合言葉を設定してください');
  const data = await db.exportAll();
  delete data.meta; // 設定や取り込み状況は控えに入れない（合言葉もここには残さない）
  data.meta = (await db.getAll('meta')).filter((m) => m.key === 'siriPending');
  const body = JSON.stringify({ key: cfg.key, action: 'backup', data: JSON.stringify(data), expenses: data.expenses.length });
  // text/plain にすると、ブラウザの事前確認（CORS）なしで Apps Script に送れる
  const res = await fetch(cfg.url, { method: 'POST', body, headers: { 'Content-Type': 'text/plain;charset=utf-8' }, redirect: 'follow' });
  if (!res.ok) throw new Error(`バックアップを送れませんでした（${res.status}）`);
  let out;
  try {
    out = await res.json();
  } catch {
    throw new Error('受け箱のスクリプトが古いようです。最新の Code.gs に差し替えてください');
  }
  if (!out.ok) throw new Error(out.error === 'bad key' ? '合言葉がスクリプトと一致しません' : 'バックアップに失敗しました');
  await setStatus({ at: new Date().toISOString(), checkedAt: new Date().toISOString(), hash: await contentHash(), error: null, count: data.expenses.length });
  return out;
}

/** 前回から20時間以上たち、中身が変わっていれば送る。送ったら true */
export async function maybeAutoBackup() {
  const cfg = await getConfig();
  if (!ready(cfg) || !navigator.onLine) return false;
  // 機種変更直後などの空のデータは送らない（復元前に空の控えが最新になるのを防ぐ）
  if ((await db.getAll('expenses')).length === 0) return false;
  const st = await getStatus();
  const last = st.checkedAt ? new Date(st.checkedAt).getTime() : 0;
  if (Date.now() - last < INTERVAL) return false;
  const hash = await contentHash();
  if (hash === st.hash) {
    await setStatus({ checkedAt: new Date().toISOString() });
    return false;
  }
  try {
    await backupNow();
    return true;
  } catch (err) {
    await setStatus({ error: err.message, checkedAt: new Date(Date.now() - INTERVAL + DAY / 24).toISOString() }); // 1時間後にもう一度
    throw err;
  }
}

async function get(params) {
  const cfg = await getConfig();
  if (!ready(cfg)) throw new Error('先に受け箱のURLと合言葉を入れてください');
  const u = new URL(cfg.url);
  u.searchParams.set('key', cfg.key);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const res = await fetch(u.href, { cache: 'no-store', redirect: 'follow' });
  if (!res.ok) throw new Error(`受け箱に接続できませんでした（${res.status}）`);
  const out = await res.json();
  if (!out.ok) throw new Error(out.error === 'bad key' ? '合言葉がスクリプトと一致しません' : 'バックアップが見つかりません');
  return out;
}

export async function listBackups() {
  return (await get({ action: 'backups' })).items || [];
}

export async function restoreBackup(id) {
  const { data } = await get({ action: 'backup', id });
  const parsed = JSON.parse(data);
  // 今の Siri連携の設定（URL・合言葉）は残したまま入れ替える
  const keep = (await db.getAll('meta')).filter((m) => m.key === 'siri');
  parsed.meta = [...(parsed.meta || []).filter((m) => m.key !== 'siri'), ...keep];
  await db.importAll(parsed);
  await setStatus({ at: new Date().toISOString(), checkedAt: new Date().toISOString(), hash: await contentHash(), error: null });
}
