/**
 * 家計簿 Siri 受け箱（Google Apps Script）
 *
 * Siri（ショートカット）から届いた「350円 食費」のような言葉を、このスプレッドシートに一時的にためる。
 * 家計簿アプリを開くと、たまった分を取り込んでから、ここから消す。
 *
 * 使い方：下の KEY に、家計簿アプリの「設定 → Siri連携」に出る合言葉を貼り付けて保存し、
 * 「デプロイ → 新しいデプロイ → ウェブアプリ」（実行ユーザー：自分、アクセス：全員）で公開する。
 */
const KEY = 'ここに合言葉を貼り付け';

const SHEET_NAME = '受け箱';
const TZ = 'Asia/Tokyo';

function sheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME);
    sh.appendRow(['id', '受付日時', '言った言葉']);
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
    const rows = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, 3).getValues() : [];
    return json_({
      ok: true,
      items: rows.filter((r) => r[0]).map((r) => ({ id: String(r[0]), at: r[1] instanceof Date ? r[1].toISOString() : String(r[1]), text: String(r[2]) })),
    });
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
  return json_({ ok: true, hello: 'kakeibo' });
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
