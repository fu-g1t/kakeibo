/**
 * 家計簿 Siri 受け箱（Google Apps Script）
 *
 * Siri（ショートカット）から届いた「350円 食費」のような言葉を、このスプレッドシートに一時的にためる。
 * 家計簿アプリを開くと、たまった分を取り込んでから、ここから消す。
 * あわせて、アプリの全データの控え（バックアップ）を「バックアップ」シートに保存する（新しい30件まで）。
 * Apple Pay（iD・クレジットカード）の支払いも、ショートカットのオートメーションから受け取って受け箱にためる。
 * お店ごとの費目は「店名ルール」シートに覚えておき、次からは自動で付ける。
 *
 * 使い方：下の KEY に、家計簿アプリの「設定 → Siri連携」に出る合言葉を貼り付けて保存し、
 * 「デプロイ → 新しいデプロイ → ウェブアプリ」（実行ユーザー：自分、アクセス：全員）で公開する。
 */
const KEY = 'ここに合言葉を貼り付け';

const SHEET_NAME = '受け箱';
const RULE_SHEET = '店名ルール';
const LATER = 'あとで'; // ショートカットのメニューで「あとで」を選んだとき（未分類のまま）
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
  if (body.action === 'pay') return pay_(key, body);
  if (body.action === 'classify') return classify_(key, body);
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
  return json_({ ok: true, hello: 'kakeibo', backup: true, pay: true });
}

// ---- Apple Pay（ショートカットの「ウォレット」オートメーション）----
// 1回目：{action:'pay', amount, merchant, card}
//   店名ルールがあれば、その費目で記録して「食費 1,200円 を記録しました」と返す。
//   なければ未分類で記録して「未登録」とだけ返す（ショートカットはこれを見てメニューを出す）。
// 2回目（未登録のときだけ）：{action:'classify', merchant, category}
//   店名ルールに保存し、受け箱にあるそのお店の未分類の支払いにも費目を付ける。「あとで」なら何もしない。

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

function pay_(key, body) {
  if (!checkKey_(key)) return text_('合言葉が違うため記録できませんでした。');
  const amount = yenOf_(body.amount);
  const merchant = String(body.merchant || '').trim();
  const card = String(body.card || '').trim();
  if (!amount) return text_('金額が読み取れなかったため記録しませんでした。');
  const category = findRule_(merchant);
  const data = { type: 'pay', amount, merchant, card, category: category || '' };
  const label = `Apple Pay ${amount}円 ${merchant}`.trim();
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sh = sheet_();
    const range = sh.getRange(sh.getLastRow() + 1, 1, 1, 4);
    range.setNumberFormat('@');
    range.setValues([[Utilities.getUuid(), new Date().toISOString(), label, JSON.stringify(data)]]);
  } finally {
    lock.releaseLock();
  }
  if (category) return text_(`${category} ${amount.toLocaleString('ja-JP')}円 を記録しました。`);
  return text_('未登録'); // ショートカットの「if」で「次と等しい：未登録」と比べるので、この一言だけにする
}

function classify_(key, body) {
  if (!checkKey_(key)) return text_('合言葉が違うため記録できませんでした。');
  const merchant = String(body.merchant || '').trim();
  const category = String(body.category || '').trim();
  if (!category || category === LATER) return text_('未分類のまま記録しました。');
  if (merchant) setRule_(merchant, category);
  // 受け箱にある、このお店の未分類の支払いに費目を付ける
  const n = norm_(merchant);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sh = sheet_();
    const last = sh.getLastRow();
    if (last > 1) {
      const rows = sh.getRange(2, 1, last - 1, 4).getValues();
      rows.forEach((r, i) => {
        const d = data_(sh, r);
        if (d && d.type === 'pay' && !d.category && norm_(d.merchant) === n) {
          d.category = category;
          sh.getRange(i + 2, 4).setValue(JSON.stringify(d));
        }
      });
    }
  } finally {
    lock.releaseLock();
  }
  return text_(merchant ? `${category}で記録しました。${merchant}は次から自動で${category}になります。` : `${category}で記録しました。`);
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
const ALIASES_ = {
  食費: ['食事', 'ご飯', 'ごはん', '昼ごはん', '昼食', 'ランチ', '夕食', '晩ごはん', '朝ごはん', '外食', 'カフェ', 'コーヒー', 'おやつ', '飲み物', 'スーパー', 'コンビニ', '食料品'],
  日用品: ['日用', '雑貨', '消耗品', 'ドラッグストア', '薬局'],
  交通: ['交通費', '電車', 'バス', 'タクシー', 'ガソリン', '駐車場', '定期券'],
  住居: ['家賃', '住宅', '光熱費', '電気', '電気代', 'ガス', 'ガス代', '水道', '水道代'],
  通信: ['通信費', '携帯', 'スマホ', 'ネット', 'インターネット'],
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
