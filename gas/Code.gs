/**
 * 家計簿 Siri 受け箱（Google Apps Script）
 *
 * Siri（ショートカット）から届いた「350円 食費」のような言葉を、このスプレッドシートに一時的にためる。
 * 家計簿アプリを開くと、たまった分を取り込んでから、ここから消す。
 * あわせて、アプリの全データの控え（バックアップ）を「バックアップ」シートに保存する（新しい30件まで）。
 * お店ごとの費目は「店名ルール」シートに覚えておく。
 * 三井住友カードの利用通知メール（Gmail）も5分ごとに見て、金額と店名を受け箱に入れる。
 *   → 最初に1回だけ、上の関数の選択で「setupMailTrigger」を選んで ▶ 実行する（Gmailを読む許可を求められる）。
 *
 * 使い方：下の KEY に、家計簿アプリの「設定 → Siri連携」に出る合言葉を貼り付けて保存し、
 * 「デプロイ → 新しいデプロイ → ウェブアプリ」（実行ユーザー：自分、アクセス：全員）で公開する。
 */
const KEY = 'ここに合言葉を貼り付け';

const SHEET_NAME = '受け箱';
const RULE_SHEET = '店名ルール';
const BACKUP_SHEET = 'バックアップ';
const BACKUP_KEEP = 30; // 残すバックアップの数
const CHUNK = 40000; // 1セルに入れる文字数（上限は5万字）
const TZ = 'Asia/Tokyo';

function sheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME);
    sh.appendRow(['id', '受付日時', '言った言葉', 'データ']);
    sh.setFrozenRows(1);
  }
  return sh;
}

function text_(s) {
  return ContentService.createTextOutput(s).setMimeType(ContentService.MimeType.TEXT);
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function checkKey_(k) {
  return KEY && KEY !== 'ここに合言葉を貼り付け' && String(k || '') === KEY;
}

// ---- Siri（ショートカット）からの記録 ----
function doPost(e) {
  let body = {};
  try {
    body = JSON.parse((e.postData && e.postData.contents) || '{}');
  } catch (err) {
    body = {};
  }
  const key = body.key || (e.parameter && e.parameter.key);
  if (body.action === 'backup') return saveBackup_(key, body);
  const text = String(body.text || (e.parameter && e.parameter.text) || '').trim();
  if (!checkKey_(key)) return text_('合言葉が違うため記録できませんでした。');
  if (!text) return text_('何も聞き取れませんでした。');

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    sheet_().appendRow([Utilities.getUuid(), new Date().toISOString(), text]);
  } finally {
    lock.releaseLock();
  }
  const p = guess_(text);
  if (!p.amount) return text_(`「${text}」を受け取りましたが、金額が聞き取れませんでした。アプリを開いて直してください。`);
  return text_(`${p.category || 'その他'} ${p.amount.toLocaleString('ja-JP')}円 を記録しました。`);
}

// ---- 家計簿アプリからの取り込み ----
// ?key=…&action=list           → たまっている分を返す
// ?key=…&action=ack&ids=a,b,c  → 取り込み済みの分を消す
function doGet(e) {
  const p = e.parameter || {};
  if (!checkKey_(p.key)) return json_({ ok: false, error: 'bad key' });
  const sh = sheet_();
  if (p.action === 'list') {
    const rows = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, 4).getValues() : [];
    return json_({
      ok: true,
      items: rows.filter((r) => r[0]).map((r) => ({ id: String(r[0]), at: r[1] instanceof Date ? r[1].toISOString() : String(r[1]), text: String(r[2]), data: data_(sh, r) })),
    });
  }
  if (p.action === 'rules') return json_({ ok: true, rules: rules_() });
  if (p.action === 'setRule') {
    const merchant = String(p.merchant || '').trim();
    if (!merchant) return json_({ ok: false, error: 'no merchant' });
    setRule_(merchant, String(p.category || '').trim());
    return json_({ ok: true, rules: rules_() });
  }
  if (p.action === 'ack') {
    const ids = new Set(String(p.ids || '').split(',').filter(Boolean));
    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      const last = sh.getLastRow();
      if (last > 1) {
        const col = sh.getRange(2, 1, last - 1, 1).getValues();
        for (let i = col.length - 1; i >= 0; i--) {
          if (ids.has(String(col[i][0]))) sh.deleteRow(i + 2);
        }
      }
    } finally {
      lock.releaseLock();
    }
    return json_({ ok: true });
  }
  if (p.action === 'backups') {
    const bs = backupSheet_();
    const rows = bs.getLastRow() > 1 ? bs.getRange(2, 1, bs.getLastRow() - 1, 4).getValues() : [];
    return json_({
      ok: true,
      items: rows
        .filter((r) => r[0])
        .map((r) => ({ id: String(r[0]), at: r[1] instanceof Date ? r[1].toISOString() : String(r[1]), expenses: Number(r[2]) || 0, size: Number(r[3]) || 0 }))
        .reverse(), // 新しい順
    });
  }
  if (p.action === 'backup') {
    const bs = backupSheet_();
    const last = bs.getLastRow();
    if (last > 1) {
      const ids = bs.getRange(2, 1, last - 1, 1).getValues();
      for (let i = 0; i < ids.length; i++) {
        if (String(ids[i][0]) === String(p.id)) {
          const width = bs.getLastColumn();
          const row = bs.getRange(i + 2, 1, 1, width).getValues()[0];
          return json_({ ok: true, data: row.slice(4).join('') });
        }
      }
    }
    return json_({ ok: false, error: 'not found' });
  }
  return json_({ ok: true, hello: 'kakeibo', backup: true });
}

// ---- 店名ルール（お店 → 費目）と、支払いデータの読み取り ----

function data_(sh, row) {
  if (row.length < 4 || !row[3]) return null;
  try {
    return JSON.parse(String(row[3]));
  } catch (err) {
    return null;
  }
}

function yenOf_(v) {
  const s = String(v == null ? '' : v).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/[,，\s]/g, '');
  const m = s.match(/\d+(?:\.\d+)?/);
  return m ? Math.round(parseFloat(m[0])) : 0;
}

// 店名の比べ方：全角・半角や大文字・小文字、空白の違いは同じとみなす
function norm_(s) {
  return String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function ruleSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(RULE_SHEET);
  if (!sh) {
    sh = ss.insertSheet(RULE_SHEET);
    sh.appendRow(['店名', '費目', '更新日時']);
    sh.setFrozenRows(1);
  }
  return sh;
}

function rules_() {
  const sh = ruleSheet_();
  const rows = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, 3).getValues() : [];
  return rows.filter((r) => r[0] && r[1]).map((r) => ({ merchant: String(r[0]), category: String(r[1]) }));
}

function findRule_(merchant) {
  const n = norm_(merchant);
  if (!n) return null;
  const r = rules_().find((x) => norm_(x.merchant) === n);
  return r ? r.category : null;
}

// category が空なら、そのお店のルールを消す
function setRule_(merchant, category) {
  const sh = ruleSheet_();
  const n = norm_(merchant);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const last = sh.getLastRow();
    const names = last > 1 ? sh.getRange(2, 1, last - 1, 1).getValues() : [];
    for (let i = names.length - 1; i >= 0; i--) {
      if (norm_(names[i][0]) === n) sh.deleteRow(i + 2);
    }
    if (category) {
      const range = sh.getRange(sh.getLastRow() + 1, 1, 1, 3);
      range.setNumberFormat('@');
      range.setValues([[merchant, category, new Date().toISOString()]]);
    }
  } finally {
    lock.releaseLock();
  }
}

// ---- カードの利用通知メール（Gmail）から記録 ----
// 三井住友カードの「ご利用のお知らせ【三井住友カード】」メールを読み、受け箱に支払いとして入れる。
// 別のアドレスから転送されてきたメールも読めるよう、差出人ではなく件名で探し、本文の送信元表記で確かめる。
const MAIL_QUERY = '(from:statement@vpass.ne.jp OR subject:三井住友カード) newer_than:3d';
const MAIL_DONE_KEY = 'mailDone2'; // 取り込み済みのメールのid（新しい300件）

// 最初に1回だけ手で実行する：5分ごとに checkMail を動かす設定を作る
function setupMailTrigger() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'checkMail')
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('checkMail').timeBased().everyMinutes(5).create();
  const n = checkMail();
  Logger.log(`設定しました。いまあるメールから ${n} 件を受け箱に入れました。`);
}

function checkMail() {
  const props = PropertiesService.getScriptProperties();
  const done = JSON.parse(props.getProperty(MAIL_DONE_KEY) || '[]');
  const seen = new Set(done);
  let added = 0;
  GmailApp.search(MAIL_QUERY, 0, 30).forEach((thread) => {
    thread.getMessages().forEach((m) => {
      const id = m.getId();
      if (seen.has(id)) return;
      const all = `${m.getFrom()}\n${m.getPlainBody() || ''}`.normalize('NFKC');
      if (!/statement@vpass\.ne\.jp/i.test(all)) return; // 三井住友カードからのメールでなければ無視
      const pays = parseCardMail_(m.getPlainBody() || '', m.getDate());
      if (!pays.length) return; // 読めなかったメールは覚えずにおく（読み方を直したら次回入る）
      seen.add(id);
      done.push(id);
      pays.forEach((p) => {
        recordPay_(p);
        added++;
      });
    });
  });
  props.setProperty(MAIL_DONE_KEY, JSON.stringify(done.slice(-300)));
  return added;
}

// 本文の例（Gmailのテキスト版。スクリプトが読むのはこちら）：
//   ご利用カード：Ａｍａｚｏｎマスター
//   ◇利用日：2026/12/24 07:59
//   ◇利用先：セブン－イレブン
//   ◇利用取引：買物
//   ◇利用金額：449円
// HTML版で見える書き方も読む：
//   Ａｍａｚｏｎマスターについてカードの利用内容をお知らせします。
//   ご利用日時：2026/12/24 07:59
//   セブン－イレブン（買物）<タブ>449円
function parseCardMail_(body, mailDate) {
  const text = String(body).normalize('NFKC').replace(/\r/g, '');
  const cardM = text.match(/ご利用カード\s*[:：]\s*([^\n]+)/) || text.match(/^\s*(.+?)について(?:カードの)?利用内容/m);
  const card = cardM ? cardM[1].trim() : '';
  let at = mailDate instanceof Date ? mailDate : new Date();
  const d = text.match(/利用日時?\s*[:：]\s*(\d{4})\/(\d{1,2})\/(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (d) {
    const p2 = (x) => String(x).padStart(2, '0');
    at = new Date(`${d[1]}-${p2(d[2])}-${p2(d[3])}T${p2(d[4] || 12)}:${d[5] || '00'}:00+09:00`);
  }
  const out = [];
  // 「◇利用先：…」「◇利用金額：…」の形式（1通に1件）
  const shopM = text.match(/利用先(?:店名)?\s*[:：]\s*([^\n]+)/);
  const amountM = text.match(/利用金額\s*[:：]\s*([\d,]+)\s*円/);
  if (amountM) {
    const amount = yenOf_(amountM[1]);
    const kindM = text.match(/利用取引\s*[:：]\s*([^\n]+)/);
    if (amount > 0) out.push({ amount, merchant: shopM ? shopM[1].trim() : '', card, at, kind: kindM ? kindM[1].trim() : '' });
    return out;
  }
  // 「店名（買物）  449円」の行。店名にかっこが入っていてもよいよう、最後のかっこを取引の種類とみなす
  // （金額が次の行に分かれていても読む）
  const re = /^[ \t]*([^\n]*\S)[ \t]*\(([^()\n]*)\)\s*([\d,]+)\s*円/gm;
  let m;
  while ((m = re.exec(text))) {
    const amount = yenOf_(m[3]);
    if (amount > 0) out.push({ amount, merchant: m[1].trim(), card, at, kind: m[2].trim() });
  }
  return out;
}

// うまく取り込めないときの確認用：関数「debugMail」を選んで ▶ 実行し、実行ログを見る（受け箱には何も入れない）
function debugMail() {
  const threads = GmailApp.search(MAIL_QUERY, 0, 10);
  Logger.log(`見つかったメール：${threads.length}件（検索：${MAIL_QUERY}）`);
  threads.forEach((t) => {
    t.getMessages().forEach((m) => {
      const body = m.getPlainBody() || '';
      Logger.log(`---\n差出人：${m.getFrom()}\n件名：${m.getSubject()}\n読み取り：${JSON.stringify(parseCardMail_(body, m.getDate()))}\n本文の最初：\n${body.slice(0, 400)}`);
    });
  });
}

// 支払いを受け箱に1行入れる（費目は店名ルールで決め、なければ未分類）
function recordPay_(p) {
  const category = findRule_(p.merchant);
  const data = { type: 'pay', amount: p.amount, merchant: p.merchant, card: p.card || '', category: category || '' };
  const at = p.at instanceof Date && !isNaN(p.at) ? p.at : new Date();
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sh = sheet_();
    const range = sh.getRange(sh.getLastRow() + 1, 1, 1, 4);
    range.setNumberFormat('@');
    range.setValues([[Utilities.getUuid(), at.toISOString(), `カード ${p.amount}円 ${p.merchant}`, JSON.stringify(data)]]);
  } finally {
    lock.releaseLock();
  }
  return category;
}

// ---- バックアップ ----
function backupSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(BACKUP_SHEET);
  if (!sh) {
    sh = ss.insertSheet(BACKUP_SHEET);
    sh.appendRow(['id', '日時', '支出の件数', '文字数', 'データ（長いと右の列に続く）']);
    sh.setFrozenRows(1);
  }
  return sh;
}

function saveBackup_(key, body) {
  if (!checkKey_(key)) return json_({ ok: false, error: 'bad key' });
  const data = String(body.data || '');
  if (!data) return json_({ ok: false, error: 'empty' });
  const chunks = [];
  for (let i = 0; i < data.length; i += CHUNK) chunks.push(data.slice(i, i + CHUNK));
  const id = Utilities.getUuid();
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const bs = backupSheet_();
    // 書式を「書式なしテキスト」にしてから書く（数字や = で始まる部分が数値や式に化けないように）
    const values = [id, new Date().toISOString(), String(Number(body.expenses) || 0), String(data.length)].concat(chunks);
    const range = bs.getRange(bs.getLastRow() + 1, 1, 1, values.length);
    range.setNumberFormat('@');
    range.setValues([values]);
    const extra = bs.getLastRow() - 1 - BACKUP_KEEP;
    if (extra > 0) bs.deleteRows(2, extra);
  } finally {
    lock.releaseLock();
  }
  return json_({ ok: true, id });
}

// ---- Siri への返事用のおおまかな読み取り（本番の読み取りはアプリ側の js/voice.js） ----
// カテゴリ名はアプリの設定に合わせる（返事の言葉だけに使い、記録される費目には影響しない）
const ALIASES_ = {
  食費: ['食事', 'ご飯', 'ごはん', '昼ごはん', '昼食', 'ランチ', '夕食', '晩ごはん', '朝ごはん', '外食', 'カフェ', 'コーヒー', 'おやつ', '飲み物', 'スーパー', 'コンビニ', '食料品', '食品'],
  日用品: ['日用', '雑貨', '消耗品', 'ドラッグストア', '薬局'],
  交通費: ['交通', '電車', 'バス', 'タクシー', 'ガソリン', '駐車場', '定期券'],
  住居: ['家賃', '住宅'],
  光熱費: ['電気', '電気代', 'ガス', 'ガス代', '水道', '水道代'],
  娯楽: ['趣味', '遊び', '映画', 'ゲーム', '本', '書籍', '飲み会'],
  その他: ['ほか', '他'],
};
const KANJI_ = { 〇: 0, 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function num_(str) {
  let s = str.replace(/[〇零一二三四五六七八九]/g, (c) => KANJI_[c]).replace(/,/g, '');
  let total = 0;
  let m = s.match(/^([\d.]*)万(.*)$/);
  if (m) { total += (m[1] === '' ? 1 : parseFloat(m[1])) * 10000; s = m[2]; }
  [['千', 1000], ['百', 100], ['十', 10]].forEach(([u, mul]) => {
    const i = s.indexOf(u);
    if (i >= 0) { const h = s.slice(0, i); total += (h === '' ? 1 : parseFloat(h)) * mul; s = s.slice(i + 1); }
  });
  if (s !== '') total += parseFloat(s);
  return Math.round(total);
}

function guess_(text) {
  const s = text.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  const m = s.match(/[¥￥]?\s*([\d,.]*[\d〇零一二三四五六七八九万千百十]+)\s*円/) || s.match(/[¥￥]\s*([\d,]+)/) || s.match(/(\d[\d,]*(?:万[\d千百十]*)?)/);
  const amount = m ? num_(m[1]) : null;
  let category = Object.keys(ALIASES_).find((c) => s.includes(c)) || null;
  if (!category) category = Object.keys(ALIASES_).find((c) => ALIASES_[c].some((w) => s.includes(w))) || null;
  return { amount: amount > 0 ? amount : null, category };
}
