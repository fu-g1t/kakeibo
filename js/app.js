import * as db from './db.js';
import { dueEntries, nextPayDate, ymd } from './recurring.js';
import * as inbox from './inbox.js';
import * as backup from './backup.js';

export const APP_VERSION = '1.4.0';

const DEFAULT_CATEGORIES = ['食費', '日用品', '交通', '住居', '通信', '娯楽', 'その他'];

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const yen = (n) => `¥${Math.round(n).toLocaleString('ja-JP')}`;
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);
const todayStr = () => ymd(new Date());
const pad = (n) => String(n).padStart(2, '0');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const WEEK = ['日', '月', '火', '水', '木', '金', '土'];

const state = {
  tab: 'home',
  year: new Date().getFullYear(),
  month: new Date().getMonth() + 1,
  categories: [],
  selectedCat: null, // 集計画面で選んだカテゴリ
};

// ---------- 共通 ----------

const UNCAT = '__uncat'; // 費目がまだ決まっていない Apple Pay の支払い（集計用のしるし）
const catKey = (x) => (x.uncategorized ? UNCAT : x.category);

function catName(id) {
  if (id === UNCAT) return '未分類';
  const c = state.categories.find((x) => x.id === id);
  return c ? c.name : '（削除済み）';
}

function parseAmount(s) {
  const n = parseInt(String(s).replace(/[^\d]/g, ''), 10);
  return Number.isFinite(n) ? n : NaN;
}

let toastTimer;
let toastAction = null;
function toast(msg, action) {
  const t = $('#toast');
  $('#toast-msg').textContent = msg;
  const btn = $('#toast-action');
  toastAction = action || null;
  btn.hidden = !action;
  if (action) btn.textContent = action.label;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; toastAction = null; }, action ? 5000 : 3000);
}
$('#toast-action').addEventListener('click', async () => {
  const a = toastAction;
  $('#toast').hidden = true;
  toastAction = null;
  if (a) await a.run();
});

function monthRange() {
  const from = `${state.year}-${pad(state.month)}-01`;
  const to = `${state.year}-${pad(state.month)}-31`;
  return [from, to];
}

async function loadCategories() {
  let cats = await db.getAll('categories');
  if (!cats.length) {
    cats = DEFAULT_CATEGORIES.map((name, i) => ({ id: uid(), name, order: i }));
    await db.putMany('categories', cats);
  }
  state.categories = cats.sort((a, b) => a.order - b.order);
}

function renderChips(container, selectedId) {
  container.innerHTML = state.categories
    .map((c) => `<button type="button" class="chip" role="radio" aria-checked="${c.id === selectedId}" data-id="${c.id}">${esc(c.name)}</button>`)
    .join('');
}

function chipValue(container) {
  const el = $('.chip[aria-checked="true"]', container);
  return el ? el.dataset.id : null;
}

document.addEventListener('click', (e) => {
  const chip = e.target.closest('.chip');
  if (!chip) return;
  $$('.chip', chip.parentElement).forEach((c) => c.setAttribute('aria-checked', String(c === chip)));
});

// ---------- タブと月の切り替え ----------

function go(tab) {
  state.tab = tab;
  $$('.view').forEach((v) => { v.hidden = v.dataset.tab !== tab; });
  $$('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.go === tab));
  window.scrollTo(0, 0);
  render();
}

$$('.tabbar button').forEach((b) => b.addEventListener('click', () => go(b.dataset.go)));

$$('[data-month]').forEach((b) =>
  b.addEventListener('click', () => {
    state.month += Number(b.dataset.month);
    if (state.month < 1) { state.month = 12; state.year--; }
    if (state.month > 12) { state.month = 1; state.year++; }
    state.selectedCat = null;
    render();
  })
);

function render() {
  if (state.tab === 'home') return renderHome();
  if (state.tab === 'summary') return renderSummary();
  if (state.tab === 'recurring') return renderRecurring();
  if (state.tab === 'settings') return renderSettings();
}

// ---------- ホーム ----------

function sortExpenses(list) {
  return list.sort((a, b) => (a.date === b.date ? (b.createdAt || '').localeCompare(a.createdAt || '') : b.date.localeCompare(a.date)));
}

function itemHtml(x) {
  const title = x.store || catName(x.category);
  const sub = [x.store ? catName(catKey(x)) : null, x.memo].filter(Boolean).join(' ・ ');
  const badgeText = { recurring: '定期', siri: 'Siri', receipt: 'レシート', pay: 'Apple Pay' }[x.source];
  const badge = badgeText ? `<span class="badge">${badgeText}</span>` : '';
  return `<div class="swipe" data-kind="expense" data-id="${x.id}"><button class="swipe-del" tabindex="-1">削除</button><button class="item" data-edit="${x.id}">
    <div class="item-main"><div class="item-title">${esc(title)}${badge}</div>${sub ? `<div class="item-sub">${esc(sub)}</div>` : ''}</div>
    <div class="item-amount">${yen(x.amount)}</div>
  </button></div>`;
}

function groupedListHtml(list) {
  if (!list.length) return '<p class="empty">この月の支出はまだありません。</p>';
  const days = new Map();
  for (const x of list) {
    if (!days.has(x.date)) days.set(x.date, []);
    days.get(x.date).push(x);
  }
  let html = '';
  for (const [date, items] of days) {
    const d = new Date(date + 'T00:00:00');
    const sum = items.reduce((s, x) => s + x.amount, 0);
    html += `<div class="day-head"><span>${d.getMonth() + 1}月${d.getDate()}日（${WEEK[d.getDay()]}）</span><span>${yen(sum)}</span></div>`;
    html += `<div class="group">${items.map(itemHtml).join('')}</div>`;
  }
  return html;
}

async function monthExpenses() {
  const [from, to] = monthRange();
  return sortExpenses(await db.expensesBetween(from, to));
}

async function renderHome() {
  const list = await monthExpenses();
  $('#home-month').textContent = `${state.year}年${state.month}月`;
  $('#home-total').textContent = yen(list.reduce((s, x) => s + x.amount, 0));
  $('#home-list').innerHTML = groupedListHtml(list);
  const pending = await inbox.getPending();
  const uncat = sortExpenses((await db.getAll('expenses')).filter((x) => x.uncategorized));
  const when = (iso) => new Date(iso).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  $('#home-pending').innerHTML =
    (uncat.length
      ? `<div class="pending"><h2>費目が決まっていない Apple Pay の支払い</h2><p class="pending-note">タップして費目を選ぶと、そのお店は次から自動で分類されます。</p>${uncat
          .map((x) => `<button data-edit="${esc(x.id)}">${esc(x.store || '店名なし')} ${yen(x.amount)}<small>${when(x.createdAt)}</small></button>`)
          .join('')}</div>`
      : '') +
    (pending.length
      ? `<div class="pending"><h2>Siriの入力で金額が分からなかったもの</h2>${pending
          .map((p) => `<button data-pending="${esc(p.id)}">「${esc(p.text)}」<small>${when(p.at)}</small></button>`)
          .join('')}</div>`
      : '');
}

$('#home-pending').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-pending]');
  if (!b) return;
  const p = (await inbox.getPending()).find((x) => x.id === b.dataset.pending);
  if (!p) return;
  openExpense({ source: 'siri', date: p.date, category: p.category, memo: p.memo || p.text, spoken: p.text, pendingId: p.id });
});

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-edit]');
  if (!b) return;
  const x = await db.get('expenses', b.dataset.edit);
  if (x) openExpense(x);
});

// ---------- 集計 ----------

async function renderSummary() {
  const list = await monthExpenses();
  const total = list.reduce((s, x) => s + x.amount, 0);
  $('#sum-month').textContent = `${state.year}年${state.month}月`;
  $('#sum-total').textContent = yen(total);
  $('#sum-count').textContent = `${list.length}件`;

  const by = new Map();
  for (const x of list) by.set(catKey(x), (by.get(catKey(x)) || 0) + x.amount);
  const rows = [...by.entries()].sort((a, b) => b[1] - a[1]);
  const max = rows.length ? rows[0][1] : 0;
  $('#sum-bars').innerHTML = rows.length
    ? rows
        .map(([id, sum]) => {
          const pct = total ? Math.round((sum / total) * 100) : 0;
          return `<button class="bar-row${state.selectedCat === id ? ' selected' : ''}" role="listitem" data-cat="${id}" title="${esc(catName(id))} ${yen(sum)}（${pct}%）">
            <span class="bar-name">${esc(catName(id))}</span>
            <span class="bar-track"><span class="bar-fill" style="display:block;width:${max ? (sum / max) * 100 : 0}%"></span></span>
            <span class="bar-val">${yen(sum)}<small>${pct}%</small></span>
          </button>`;
        })
        .join('')
    : '<p class="empty">この月の支出はまだありません。</p>';

  if (state.selectedCat && by.has(state.selectedCat)) {
    const sel = list.filter((x) => catKey(x) === state.selectedCat);
    $('#sum-detail').innerHTML = `<div class="day-head"><span>${esc(catName(state.selectedCat))}の支出</span><span>${sel.length}件</span></div><div class="group">${sel.map(itemHtml).join('')}</div>`;
  } else {
    $('#sum-detail').innerHTML = rows.length ? '<p class="note center">カテゴリをタップすると、その支出だけを表示します。</p>' : '';
  }
}

$('#sum-bars').addEventListener('click', (e) => {
  const r = e.target.closest('[data-cat]');
  if (!r) return;
  state.selectedCat = state.selectedCat === r.dataset.cat ? null : r.dataset.cat;
  renderSummary();
});

// ---------- 支出の入力・確認フォーム ----------

let editing = null; // 編集中の支出（新規なら source などの初期値を持つ）

function openExpense(x) {
  editing = x;
  const isNew = !x.id;
  $('#expense-title').textContent = isNew ? '支出を入力' : x.uncategorized ? '費目を選ぶ' : '支出を編集';
  $('#f-amount').value = x.amount ? x.amount.toLocaleString('ja-JP') : '';
  $('#f-date').value = x.date || todayStr();
  $('#f-memo').value = x.memo || '';
  renderChips($('#f-cats'), x.uncategorized ? null : x.category || state.categories[0]?.id);
  $('#f-delete').hidden = isNew && !x.pendingId;
  $('#f-delete').textContent = x.pendingId ? 'このSiriの入力を捨てる' : 'この支出を削除';
  $('#expense-sheet').hidden = false;
  // iPhoneはタップの処理中に focus しないとキーボードが出ないので、待たずにすぐ呼ぶ
  if (isNew) {
    const amt = $('#f-amount');
    amt.focus({ preventScroll: true });
    amt.select();
  }
}

$('#f-amount').addEventListener('blur', (e) => {
  const n = parseAmount(e.target.value);
  if (Number.isFinite(n)) e.target.value = n.toLocaleString('ja-JP');
});

function closeSheets() {
  $$('.sheet-backdrop').forEach((s) => { s.hidden = true; });
  editing = null;
  editingRec = null;
}
$$('[data-close]').forEach((b) => b.addEventListener('click', closeSheets));
$$('.sheet-backdrop').forEach((s) => s.addEventListener('click', (e) => { if (e.target === s) closeSheets(); }));

$('#expense-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const amount = parseAmount($('#f-amount').value);
  if (!Number.isFinite(amount) || amount <= 0) {
    toast('金額を入力してください');
    $('#f-amount').focus();
    return;
  }
  const date = $('#f-date').value || todayStr();
  const category = chipValue($('#f-cats'));
  if (!category) {
    toast('カテゴリを選んでください');
    return;
  }
  const before = editing;
  const x = {
    ...editing,
    id: editing.id || uid(),
    date,
    amount,
    store: editing.store || '',
    memo: $('#f-memo').value.trim(),
    category,
    uncategorized: false,
    source: editing.source || 'manual',
    createdAt: editing.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const pendingId = x.pendingId;
  delete x.pendingId;
  await db.put('expenses', x);
  if (pendingId) await inbox.setPending((await inbox.getPending()).filter((p) => p.id !== pendingId));
  closeSheets();
  // 保存した支出の月を表示する
  const [y, m] = date.split('-').map(Number);
  state.year = y;
  state.month = m;
  toast(`${yen(amount)} を保存しました`);
  // Apple Pay の支払いで費目を決めた・変えたら、そのお店のルールとして覚える
  if (x.source === 'pay' && x.store && (before.uncategorized || before.category !== category)) {
    learnStore(x.store, category);
  }
  render();
});

$('#f-delete').addEventListener('click', async () => {
  if (editing?.pendingId) {
    await inbox.setPending((await inbox.getPending()).filter((p) => p.id !== editing.pendingId));
    closeSheets();
    render();
    return;
  }
  if (!editing?.id) return;
  if (!confirm('この支出を削除しますか？')) return;
  await db.del('expenses', editing.id);
  closeSheets();
  toast('削除しました');
  render();
});

async function learnStore(store, categoryId) {
  const name = catName(categoryId);
  try {
    await inbox.setRule(store, name);
    const n = await inbox.applyRules(state.categories);
    toast(`「${store}」は次から${name}で記録します${n ? `（ほかの${n}件も${name}にしました）` : ''}`);
  } catch (err) {
    console.warn(err);
    toast(`お店のルールを保存できませんでした：${err.message}`);
  }
  render();
}

$('#btn-manual').addEventListener('click', () => openExpense({ source: 'manual' }));

// ---------- 定期支出 ----------

let editingRec = null;

async function applyRecurring() {
  const list = await db.getAll('recurring');
  const today = todayStr();
  let added = 0;
  for (const r of list) {
    const { entries, doneThrough } = dueEntries(r, today);
    for (const en of entries) {
      await db.put('expenses', {
        id: `rec_${r.id}_${en.month}`,
        date: en.date,
        amount: r.amount,
        store: r.name,
        memo: '',
        category: r.category,
        source: 'recurring',
        recurringId: r.id,
        createdAt: new Date().toISOString(),
      });
      added++;
    }
    if (doneThrough !== (r.doneThrough || null)) await db.put('recurring', { ...r, doneThrough });
  }
  if (added) toast(`定期支出を${added}件入力しました`);
  return added;
}

async function renderRecurring() {
  const list = (await db.getAll('recurring')).sort((a, b) => a.day - b.day || a.name.localeCompare(b.name));
  const today = todayStr();
  const active = list.filter((r) => !r.endDate || r.endDate >= today);
  $('#rec-total').textContent = yen(active.reduce((s, r) => s + r.amount, 0));
  if (!list.length) {
    $('#rec-list').innerHTML = '<p class="empty">まだ登録がありません。家賃やサブスクなど、毎月決まった支出を「＋ 追加」から登録してください。</p>';
    return;
  }
  $('#rec-list').innerHTML = `<div class="group">${list
    .map((r) => {
      const next = nextPayDate(r, today);
      const nextTxt = next ? `次回 ${Number(next.slice(5, 7))}月${Number(next.slice(8))}日` : '終了';
      return `<div class="swipe" data-kind="recurring" data-id="${r.id}"><button class="swipe-del" tabindex="-1">削除</button><button class="item" data-rec="${r.id}">
        <div class="item-main"><div class="item-title">${esc(r.name)}</div>
        <div class="item-sub">毎月${r.day === 31 ? '末' : r.day + '日'} ・ ${esc(catName(r.category))} ・ ${nextTxt}</div></div>
        <div class="item-amount">${yen(r.amount)}</div>
      </button></div>`;
    })
    .join('')}</div>`;
}

$('#rec-list').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-rec]');
  if (!b) return;
  const r = await db.get('recurring', b.dataset.rec);
  if (r) openRecurring(r);
});

$('#r-day').innerHTML = Array.from({ length: 31 }, (_, i) => i + 1)
  .map((d) => `<option value="${d}">${d === 31 ? '月末' : d + '日'}</option>`)
  .join('');

function openRecurring(r) {
  editingRec = r;
  const isNew = !r.id;
  $('#recurring-title').textContent = isNew ? '定期支出を登録' : '定期支出を編集';
  $('#r-name').value = r.name || '';
  $('#r-amount').value = r.amount ? r.amount.toLocaleString('ja-JP') : '';
  $('#r-day').value = String(r.day || new Date().getDate());
  $('#r-start').value = r.startDate || todayStr();
  $('#r-end').value = r.endDate || '';
  renderChips($('#r-cats'), r.category || state.categories[0]?.id);
  $('#r-delete').hidden = isNew;
  $('#recurring-sheet').hidden = false;
}

$('#btn-add-recurring').addEventListener('click', () => openRecurring({}));
$('#r-amount').addEventListener('blur', (e) => {
  const n = parseAmount(e.target.value);
  if (Number.isFinite(n)) e.target.value = n.toLocaleString('ja-JP');
});

$('#recurring-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const amount = parseAmount($('#r-amount').value);
  if (!Number.isFinite(amount) || amount <= 0) {
    toast('金額を入力してください');
    return;
  }
  const startDate = $('#r-start').value || todayStr();
  const endDate = $('#r-end').value || null;
  if (endDate && endDate < startDate) {
    toast('終了日は開始日より後にしてください');
    return;
  }
  const r = {
    ...editingRec,
    id: editingRec.id || uid(),
    name: $('#r-name').value.trim(),
    amount,
    day: Number($('#r-day').value),
    category: chipValue($('#r-cats')),
    startDate,
    endDate,
    doneThrough: editingRec.doneThrough || null,
  };
  await db.put('recurring', r);
  closeSheets();
  const added = await applyRecurring();
  if (!added) toast('保存しました');
  render();
});

$('#r-delete').addEventListener('click', async () => {
  if (!editingRec?.id) return;
  if (!confirm('この定期支出をやめますか？（これまでに入った支出は残ります）')) return;
  await db.del('recurring', editingRec.id);
  closeSheets();
  toast('定期支出をやめました');
  render();
});

// ---------- 設定 ----------

async function renderSettings() {
  const expenses = await db.getAll('expenses');
  const recs = await db.getAll('recurring');
  const used = new Set([...expenses.map((x) => x.category), ...recs.map((r) => r.category)]);
  const n = state.categories.length;
  $('#cat-list').innerHTML = state.categories
    .map(
      (c, i) => `<div class="cat-row" data-id="${c.id}">
        <input type="text" value="${esc(c.name)}" maxlength="20" aria-label="カテゴリ名">
        <button type="button" data-act="up" ${i === 0 ? 'disabled' : ''} aria-label="上へ">↑</button>
        <button type="button" data-act="down" ${i === n - 1 ? 'disabled' : ''} aria-label="下へ">↓</button>
        <button type="button" class="del" data-act="del" ${used.has(c.id) || n <= 1 ? 'disabled' : ''} aria-label="削除" title="${used.has(c.id) ? '使っているカテゴリは削除できません' : '削除'}">✕</button>
      </div>`
    )
    .join('');
  const last = (await db.get('meta', 'lastExport'))?.value;
  if (last) {
    const days = Math.floor((Date.now() - new Date(last).getTime()) / 86400000);
    $('#last-export').textContent = `最後に書き出した日：${new Date(last).toLocaleDateString('ja-JP')}（${days}日前）`;
  } else {
    $('#last-export').textContent = 'まだ一度も書き出していません。';
  }
  $('#app-version').textContent = APP_VERSION;
  await renderSiri();
  await renderBackup();
  await renderRules();
}

function rulesHtml(rules) {
  if (!rules.length) return '<p class="empty">まだありません。Apple Payで払ったお店の費目を選ぶと、ここに増えていきます。</p>';
  return rules
    .slice()
    .sort((a, b) => a.merchant.localeCompare(b.merchant, 'ja'))
    .map((r) => {
      const names = state.categories.map((c) => c.name);
      if (!names.includes(r.category)) names.push(r.category);
      return `<div class="rule-row" data-store="${esc(r.merchant)}">
        <span class="rule-store">${esc(r.merchant)}</span>
        <select aria-label="${esc(r.merchant)}の費目">${names.map((n) => `<option${n === r.category ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select>
        <button type="button" class="del" data-act="del-rule" aria-label="削除">✕</button>
      </div>`;
    })
    .join('');
}

let rulesFetched = false;
async function renderRules() {
  $('#rule-list').innerHTML = rulesHtml(await inbox.getRules());
  if (rulesFetched) return;
  rulesFetched = true; // 設定を開いたら一度だけスプレッドシートから取り直す
  try {
    const rules = await inbox.refreshRules();
    if (state.tab === 'settings') $('#rule-list').innerHTML = rulesHtml(rules);
  } catch (err) {
    console.warn('rules', err);
  }
}

$('#rule-list').addEventListener('change', async (e) => {
  if (e.target.tagName !== 'SELECT') return;
  const store = e.target.closest('.rule-row').dataset.store;
  try {
    await inbox.setRule(store, e.target.value);
    toast(`「${store}」を${e.target.value}にしました`);
  } catch (err) {
    toast(err.message);
  }
  renderRules();
});

$('#rule-list').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-act="del-rule"]');
  if (!b) return;
  const store = b.closest('.rule-row').dataset.store;
  if (!confirm(`「${store}」のルールを消しますか？（次に払ったとき、また費目を聞きます）`)) return;
  try {
    await inbox.setRule(store, '');
    toast('消しました');
  } catch (err) {
    toast(err.message);
  }
  renderRules();
});

async function renderBackup() {
  const st = await backup.getStatus();
  const el = $('#backup-status');
  const cfg = await inbox.getConfig();
  if (!cfg.url) el.textContent = 'Siri連携の受け箱URLを入れると、自動でバックアップします。';
  else if (st.error) el.textContent = `バックアップできませんでした：${st.error}`;
  else if (st.at) el.textContent = `最後のバックアップ：${new Date(st.at).toLocaleString('ja-JP')}`;
  else el.textContent = 'まだバックアップしていません。';
}

$('#btn-backup-now').addEventListener('click', async (e) => {
  e.target.disabled = true;
  try {
    await backup.backupNow();
    toast('バックアップしました');
  } catch (err) {
    toast(err.message);
  } finally {
    e.target.disabled = false;
    renderBackup();
  }
});

$('#btn-backup-restore').addEventListener('click', async () => {
  const list = $('#restore-list');
  list.innerHTML = '<p class="empty">読み込み中…</p>';
  $('#restore-sheet').hidden = false;
  try {
    const items = await backup.listBackups();
    list.innerHTML = items.length
      ? `<div class="group">${items
          .map((b) => `<button class="item" data-restore="${esc(b.id)}"><div class="item-main"><div class="item-title">${esc(new Date(b.at).toLocaleString('ja-JP'))}</div><div class="item-sub">支出 ${b.expenses}件</div></div></button>`)
          .join('')}</div>`
      : '<p class="empty">バックアップはまだありません。</p>';
  } catch (err) {
    list.innerHTML = `<p class="empty">${esc(err.message)}</p>`;
  }
});

$('#restore-list').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-restore]');
  if (!b) return;
  const when = $('.item-title', b).textContent;
  if (!confirm(`${when} の時点のデータで、今のデータをすべて置き換えます。よろしいですか？`)) return;
  try {
    await backup.restoreBackup(b.dataset.restore);
    await loadCategories();
    closeSheets();
    toast('復元しました');
    go('home');
  } catch (err) {
    toast(err.message || '復元できませんでした');
  }
});

async function runAutoBackup() {
  try {
    await backup.maybeAutoBackup();
  } catch (err) {
    console.warn('backup', err);
  }
  if (state.tab === 'settings') renderBackup();
}

async function renderSiri() {
  let cfg = await inbox.getConfig();
  if (!cfg.key) {
    await inbox.setConfig({ key: inbox.newKey() });
    cfg = await inbox.getConfig();
  }
  if (document.activeElement !== $('#siri-key')) $('#siri-key').value = cfg.key;
  if (document.activeElement !== $('#siri-url')) $('#siri-url').value = cfg.url;
  const st = $('#siri-status');
  if (!cfg.url) st.textContent = '受け箱のURLを入れると、アプリを開くたびに取り込みます。';
  else if (cfg.lastError) st.textContent = `取り込めませんでした：${cfg.lastError}`;
  else if (cfg.lastSync) st.textContent = `最後に確認した日時：${new Date(cfg.lastSync).toLocaleString('ja-JP')}`;
  else st.textContent = 'まだ取り込んでいません。';
}

$('#siri-url').addEventListener('change', async (e) => {
  const url = e.target.value.trim();
  if (url && !/^https:\/\/script\.google(usercontent)?\.com\//.test(url)) {
    toast('Google Apps Script のウェブアプリのURLを入れてください');
    return;
  }
  await inbox.setConfig({ url, lastError: null });
  toast('保存しました');
  runSync(true);
});

$('#siri-key').addEventListener('change', async (e) => {
  const key = e.target.value.trim();
  if (key.length < 8) {
    toast('合言葉が短すぎます');
    renderSiri();
    return;
  }
  await inbox.setConfig({ key, lastError: null });
  toast('合言葉を保存しました');
});

$('#btn-siri-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('#siri-key').value);
    toast('コピーしました');
  } catch {
    $('#siri-key').select();
    toast('長押しでコピーしてください');
  }
});

$('#btn-siri-newkey').addEventListener('click', async () => {
  if (!confirm('合言葉を作り直すと、スクリプトとショートカットの合言葉も貼り直す必要があります。作り直しますか？')) return;
  await inbox.setConfig({ key: inbox.newKey() });
  renderSiri();
});

$('#btn-siri-sync').addEventListener('click', () => runSync(true));

let syncing = false;
async function runSync(manual = false) {
  if (syncing) return;
  syncing = true;
  try {
    const r = await inbox.syncInbox(state.categories);
    if (r === null) {
      if (manual) toast(navigator.onLine ? '受け箱のURLを先に入れてください' : 'オフラインのため取り込めません');
    } else if (r.added || r.pending) {
      toast(`Siri・Apple Payの記録を${r.added}件取り込みました${r.pending ? `（${r.pending}件は要確認）` : ''}`);
      render();
    } else if (manual) {
      toast('新しい入力はありませんでした');
    }
  } catch (err) {
    console.error(err);
    if (manual) toast(err.message || '取り込めませんでした');
  } finally {
    syncing = false;
    if (state.tab === 'settings') renderSiri();
    runAutoBackup();
  }
}

async function saveCategoryOrder() {
  state.categories.forEach((c, i) => { c.order = i; });
  await db.putMany('categories', state.categories);
}

$('#cat-list').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const id = b.closest('.cat-row').dataset.id;
  const i = state.categories.findIndex((c) => c.id === id);
  if (b.dataset.act === 'up' && i > 0) {
    [state.categories[i - 1], state.categories[i]] = [state.categories[i], state.categories[i - 1]];
    await saveCategoryOrder();
  } else if (b.dataset.act === 'down' && i < state.categories.length - 1) {
    [state.categories[i + 1], state.categories[i]] = [state.categories[i], state.categories[i + 1]];
    await saveCategoryOrder();
  } else if (b.dataset.act === 'del') {
    if (!confirm(`「${state.categories[i].name}」を削除しますか？`)) return;
    await db.del('categories', id);
    state.categories.splice(i, 1);
    await saveCategoryOrder();
  }
  renderSettings();
});

$('#cat-list').addEventListener('change', async (e) => {
  if (e.target.tagName !== 'INPUT') return;
  const id = e.target.closest('.cat-row').dataset.id;
  const c = state.categories.find((x) => x.id === id);
  const name = e.target.value.trim();
  if (!name) { e.target.value = c.name; return; }
  const oldName = c.name;
  c.name = name;
  await db.put('categories', c);
  toast('名前を変えました');
  // 店名ルールは費目の名前で覚えているので、あわせて書き換える
  const rules = (await inbox.getRules()).filter((r) => r.category === oldName);
  try {
    for (const r of rules) await inbox.setRule(r.merchant, name);
    if (rules.length) toast(`名前を変えました（お店のルール${rules.length}件も変更。ショートカットのメニューの名前も変えてください）`);
  } catch (err) {
    toast(`お店のルールを書き換えられませんでした：${err.message}`);
  }
  renderRules();
});

$('#cat-add').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#cat-new').value.trim();
  if (!name) return;
  const c = { id: uid(), name, order: state.categories.length };
  await db.put('categories', c);
  state.categories.push(c);
  $('#cat-new').value = '';
  renderSettings();
});

// 書き出し：共有シート（「ファイル」に保存）が使えればそれを、なければダウンロード
async function saveFile(blob, filename) {
  const file = new File([blob], filename, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: filename });
      return true;
    } catch (err) {
      if (err.name === 'AbortError') return false;
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  return true;
}

const stamp = () => todayStr().replace(/-/g, '');

$('#btn-export').addEventListener('click', async () => {
  const data = await db.exportAll();
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
  if (await saveFile(blob, `kakeibo-${stamp()}.json`)) {
    await db.put('meta', { key: 'lastExport', value: new Date().toISOString() });
    renderSettings();
  }
});

$('#btn-export-csv').addEventListener('click', async () => {
  const list = (await db.getAll('expenses')).sort((a, b) => a.date.localeCompare(b.date));
  const q = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
  const lines = [['日付', '金額', 'カテゴリ', '店名', 'メモ', '入力方法'].map(q).join(',')];
  const src = { manual: '手入力', receipt: 'レシート', recurring: '定期支出', siri: 'Siri', pay: 'Apple Pay' };
  for (const x of list) lines.push([x.date, x.amount, catName(catKey(x)), x.store, x.memo, src[x.source] || ''].map(q).join(','));
  const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv' });
  saveFile(blob, `kakeibo-${stamp()}.csv`);
});

$('#btn-import').addEventListener('click', () => $('#file-import').click());
$('#file-import').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const n = Array.isArray(data.expenses) ? data.expenses.length : 0;
    if (!confirm(`このファイルの内容（支出${n}件）で、今のデータをすべて置き換えます。よろしいですか？`)) return;
    await db.importAll(data);
    await loadCategories();
    toast('読み込みました');
    go('home');
  } catch (err) {
    console.error(err);
    toast(err instanceof SyntaxError ? 'ファイルを読めませんでした' : err.message);
  }
});

// ---------- スワイプで削除（iPhoneのリストと同じ操作） ----------

const DEL_W = 88;
let openSwipe = null; // 削除ボタンが出ている行
let drag = null;
let suppressClick = false;

function setX(row, x, animate) {
  const item = $('.item', row);
  item.style.transition = animate ? 'transform .2s ease-out' : 'none';
  item.style.transform = x ? `translateX(${x}px)` : '';
  row.classList.toggle('open', x < 0);
}

function closeSwipe() {
  if (openSwipe) setX(openSwipe, 0, true);
  openSwipe = null;
}

document.addEventListener('touchstart', (e) => {
  const row = e.target.closest('.swipe');
  suppressClick = false;
  if (openSwipe && openSwipe !== row) {
    closeSwipe();
    suppressClick = true;
  }
  if (!row || e.target.closest('.swipe-del')) return;
  const t = e.touches[0];
  drag = { row, x0: t.clientX, y0: t.clientY, base: row === openSwipe ? -DEL_W : 0, dx: 0, dir: null };
}, { passive: true });

document.addEventListener('touchmove', (e) => {
  if (!drag) return;
  const t = e.touches[0];
  const dx = t.clientX - drag.x0;
  const dy = t.clientY - drag.y0;
  if (!drag.dir) {
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
    drag.dir = Math.abs(dx) > Math.abs(dy) ? 'h' : 'v';
  }
  if (drag.dir !== 'h') return;
  e.preventDefault();
  drag.dx = dx;
  const w = drag.row.offsetWidth;
  const x = Math.max(-w, Math.min(0, drag.base + dx));
  setX(drag.row, x, false);
}, { passive: false });

document.addEventListener('touchend', () => {
  if (!drag) return;
  const { row, base, dx, dir } = drag;
  drag = null;
  if (!dir && base < 0) {
    // 開いている行をタップしたら閉じるだけ
    closeSwipe();
    suppressClick = true;
    return;
  }
  if (dir !== 'h') return;
  suppressClick = true;
  const x = base + dx;
  if (x < -row.offsetWidth * 0.6) {
    swipeDelete(row); // 大きく引ききったらそのまま削除
  } else if (x < -DEL_W / 2) {
    setX(row, -DEL_W, true);
    openSwipe = row;
  } else {
    setX(row, 0, true);
    if (openSwipe === row) openSwipe = null;
  }
});

// スワイプ直後や、開いている行を閉じるためのタップでは編集画面を開かない
document.addEventListener('click', (e) => {
  if (suppressClick) {
    suppressClick = false;
    if (!e.target.closest('.swipe-del')) {
      e.stopPropagation();
      e.preventDefault();
    }
  }
}, true);

document.addEventListener('click', (e) => {
  const b = e.target.closest('.swipe-del');
  if (b) swipeDelete(b.closest('.swipe'));
});

async function swipeDelete(row) {
  const { kind, id } = row.dataset;
  openSwipe = null;
  const store = kind === 'recurring' ? 'recurring' : 'expenses';
  const old = await db.get(store, id);
  if (!old) return render();
  row.style.transition = 'opacity .2s';
  row.style.opacity = '0';
  await db.del(store, id);
  setTimeout(render, 180);
  const label = kind === 'recurring' ? `定期支出「${old.name}」をやめました` : `${yen(old.amount)} を削除しました`;
  toast(label, {
    label: '元に戻す',
    run: async () => {
      await db.put(store, old);
      render();
    },
  });
}

// ---------- 起動 ----------

async function init() {
  await loadCategories();
  await applyRecurring();
  render();
  runSync();

  // ブラウザにデータを消さないよう頼む（ホーム画面に追加していると認められやすい）
  if (navigator.storage && navigator.storage.persist) {
    const persisted = (await navigator.storage.persisted?.()) || (await navigator.storage.persist().catch(() => false));
    $('#persist-note').textContent = persisted
      ? 'このiPhoneでは、データを消さずに保持するよう設定されています。'
      : 'ホーム画面に追加して使うと、データが消えにくくなります。';
  }

  // 日付が変わってから戻ってきたときにも定期支出を入れる
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'visible') {
      if (await applyRecurring()) render();
      runSync();
    }
  });

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('service worker', e));
  }
}

init();
