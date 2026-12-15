// Siri（音声入力）で言った文から 金額・カテゴリ・メモ・日付 を取り出す。
// 例：「350円 食費」「食費 350円 ランチ」「昨日 交通 1,200円」「1万2千円 住居」

const KANJI_DIGIT = { 〇: 0, 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

// よく言いそうな言葉 → カテゴリ名（カテゴリ名そのものは常に優先）
const ALIASES = {
  食費: ['食事', 'ご飯', 'ごはん', '昼ごはん', '昼食', 'ランチ', '夕食', '晩ごはん', '朝ごはん', '外食', 'カフェ', 'コーヒー', 'おやつ', '飲み物', 'スーパー', 'コンビニ', '食料品'],
  日用品: ['日用', '雑貨', '消耗品', 'ドラッグストア', '薬局'],
  交通: ['交通費', '電車', 'バス', 'タクシー', 'ガソリン', '駐車場', '定期券'],
  住居: ['家賃', '住宅', '光熱費', '電気', '電気代', 'ガス', 'ガス代', '水道', '水道代'],
  通信: ['通信費', '携帯', 'スマホ', 'ネット', 'インターネット'],
  娯楽: ['趣味', '遊び', '映画', 'ゲーム', '本', '書籍', '飲み会'],
  その他: ['ほか', '他'],
};

const toHalf = (s) =>
  s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/[，、。．\s　]+/g, ' ');

// 「1万2千」「3千5百」「二千」「1.5万」などを数にする
function kanjiNumber(str) {
  let s = str.replace(/[〇零一二三四五六七八九]/g, (c) => KANJI_DIGIT[c]).replace(/,/g, '');
  let total = 0;
  let m;
  if ((m = s.match(/^([\d.]*)万(.*)$/))) {
    total += (m[1] === '' ? 1 : parseFloat(m[1])) * 10000;
    s = m[2];
  }
  let rest = 0;
  for (const [unit, mul] of [['千', 1000], ['百', 100], ['十', 10]]) {
    const i = s.indexOf(unit);
    if (i >= 0) {
      const head = s.slice(0, i);
      rest += (head === '' ? 1 : parseFloat(head)) * mul;
      s = s.slice(i + 1);
    }
  }
  if (s !== '') rest += parseFloat(s);
  const n = Math.round(total + rest);
  return Number.isFinite(n) ? n : NaN;
}

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/**
 * @param {string} text   音声入力の文字
 * @param {{id:string,name:string}[]} categories
 * @param {Date} now
 * @returns {{amount:number|null, category:string|null, memo:string, date:string}}
 */
export function parseSpoken(text, categories, now = new Date()) {
  let s = toHalf(String(text || '')).trim();
  let date = ymd(now);

  // 日付：「昨日」「おととい」
  const rel = [['一昨日', 2], ['おととい', 2], ['昨日', 1], ['きのう', 1], ['今日', 0], ['きょう', 0]];
  for (const [w, back] of rel) {
    if (s.includes(w)) {
      const d = new Date(now);
      d.setDate(d.getDate() - back);
      date = ymd(d);
      s = s.replace(w, ' ');
      break;
    }
  }

  // 金額：「¥350」「350円」「1万2千円」、円がなければ最初の数
  let amount = null;
  const yenRe = /[¥￥]?\s*([\d,.]*[\d〇零一二三四五六七八九万千百十]+)\s*円/;
  let m = s.match(yenRe) || s.match(/[¥￥]\s*([\d,]+)/) || s.match(/(\d[\d,]*(?:万[\d千百十]*)?)/);
  if (m) {
    const n = kanjiNumber(m[1]);
    if (Number.isFinite(n) && n > 0) {
      amount = n;
      s = s.replace(m[0], ' ');
    }
  }

  // カテゴリ：名前そのもの → よく言う言葉 の順に探す
  let category = null;
  const byName = [...categories].sort((a, b) => b.name.length - a.name.length);
  for (const c of byName) {
    if (s.includes(c.name)) {
      category = c.id;
      s = s.replace(c.name, ' ');
      break;
    }
  }
  let aliasWord = null;
  if (!category) {
    outer: for (const [catName, words] of Object.entries(ALIASES)) {
      const c = categories.find((x) => x.name === catName);
      if (!c) continue;
      for (const w of [...words].sort((a, b) => b.length - a.length)) {
        if (s.includes(w)) {
          category = c.id;
          aliasWord = w; // 「ランチ」などはメモにも残す
          break outer;
        }
      }
    }
  }

  const memo = s.replace(/\s+/g, ' ').replace(/^[\s、,]+|[\s、,]+$/g, '').trim() || (aliasWord ?? '');
  return { amount, category, memo, date };
}
