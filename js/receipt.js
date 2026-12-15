// レシートのOCR結果（テキスト）から 合計金額・日付・店名 を取り出す。
// 画像は扱わず文字列だけを受け取るので、Node でもテストできる。

const FULL_TO_HALF = (s) =>
  s.replace(/[０-９Ａ-Ｚａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[，、]/g, ',')
    .replace(/[．。]/g, '.')
    .replace(/[／]/g, '/')
    .replace(/[：]/g, ':')
    .replace(/[－ー―‐]/g, (c, i, str) => (/\d/.test(str[i - 1] || '') && /\d/.test(str[i + 1] || '') ? '-' : c))
    .replace(/[￥]/g, '¥')
    .replace(/\\(?=\s*\d)/g, '¥')
    .replace(/　/g, ' ');

// OCR では漢字の間に空白が入ることが多い（「合 計」）。比較用に空白を詰めた行も作る。
const squash = (s) => s.replace(/\s+/g, '');

const TOTAL_WORDS = ['合計', 'ご請求', '請求額', 'お買上計', 'お買上げ計', 'お買い上げ計', '総合計', '総額', 'お支払', 'TOTAL', 'Total'];
// OCR が「合計」を読み違えやすい形（合間・合言・合訂 など）
const TOTAL_FUZZY = /^合[計言間訂討許什]/;
// 「合計」を含んでも総額ではない行（小計・お預り・お釣り・税率ごとの対象額・税額など）
const EXCLUDE_WORDS = ['小計', '預', '釣', 'おつり', '対象', '内税', '外税', '消費税', '税額', '税等', '点数', '割引', '値引', 'ポイント', 'Pt'];

// 行の中の金額らしい数値を拾う。「1,234」「¥1234」「1234円」など。
function amountsIn(line) {
  const out = [];
  const re = /¥?\s*(\d{1,3}(?:[,.]\d{3})+|\d+)\s*(円)?/g;
  let m;
  while ((m = re.exec(line))) {
    const raw = m[1];
    // 「1.234」は桁区切りとみなす（日本のレシートに小数の金額はない）
    const n = parseInt(raw.replace(/[,.]/g, ''), 10);
    if (!Number.isFinite(n)) continue;
    out.push({ value: n, yen: m[0].includes('¥') || Boolean(m[2]) });
  }
  return out;
}

function findTotal(lines) {
  // 1) 「合計」などの語を含む行（小計・お預り・お釣りなどを除く）
  for (let i = 0; i < lines.length; i++) {
    const sq = squash(lines[i]);
    const hasTotal = TOTAL_WORDS.some((w) => sq.includes(w)) || TOTAL_FUZZY.test(sq);
    if (!hasTotal) continue;
    if (EXCLUDE_WORDS.some((w) => sq.includes(w))) continue;
    let nums = amountsIn(sq).filter((a) => a.value > 0 && a.value < 10000000);
    // 合計の語の後ろにある数を優先
    const idx = Math.max(0, ...TOTAL_WORDS.map((w) => sq.indexOf(w)));
    const after = amountsIn(sq.slice(idx)).filter((a) => a.value > 0 && a.value < 10000000);
    if (after.length) nums = after;
    if (!nums.length && i + 1 < lines.length) {
      nums = amountsIn(squash(lines[i + 1])).filter((a) => a.value > 0 && a.value < 10000000);
    }
    if (nums.length) {
      return { value: nums[nums.length - 1].value, sure: true };
    }
  }
  // 2) 見つからなければ、お預り・お釣り以外の「¥付き」金額のうち最大のもの
  let best = null;
  for (const line of lines) {
    const sq = squash(line);
    if (/預|釣|おつり|TEL|電話|No\.|№/.test(sq)) continue;
    for (const a of amountsIn(sq)) {
      if (!a.yen || a.value <= 0 || a.value >= 10000000) continue;
      if (!best || a.value > best) best = a.value;
    }
  }
  return best ? { value: best, sure: false } : null;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function validDate(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(y, m - 1, d);
  if (dt.getMonth() !== m - 1) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

function findDate(lines, today = new Date()) {
  const thisYear = today.getFullYear();
  for (const line of lines) {
    const s = squash(line);
    let m;
    // 令和 / R
    if ((m = s.match(/(?:令和|R)(\d{1,2}|元)[年.\/-](\d{1,2})[月.\/-](\d{1,2})/))) {
      const ry = m[1] === '元' ? 1 : parseInt(m[1], 10);
      const v = validDate(2018 + ry, +m[2], +m[3]);
      if (v) return v;
    }
    // 2026年12月15日 / 2026/12/15 / 2026-12-15 / 2026.12.15
    if ((m = s.match(/(20\d{2})[年.\/-](\d{1,2})[月.\/-](\d{1,2})/))) {
      const v = validDate(+m[1], +m[2], +m[3]);
      if (v) return v;
    }
    // 26/12/15（2桁年）
    if ((m = s.match(/(?:^|[^\d])(\d{2})[.\/-](\d{1,2})[.\/-](\d{1,2})(?:[^\d]|$)/))) {
      const y = 2000 + parseInt(m[1], 10);
      if (Math.abs(y - thisYear) <= 1) {
        const v = validDate(y, +m[2], +m[3]);
        if (v) return v;
      }
    }
    // 12月15日（年なし）
    if ((m = s.match(/(\d{1,2})月(\d{1,2})日/))) {
      const v = validDate(thisYear, +m[1], +m[2]);
      if (v) return v;
    }
  }
  return null;
}

function findStore(lines) {
  // 上から数行のうち、日本語や英字が多く、数字・記号ばかりでない行を店名とみなす
  const head = lines.slice(0, 6);
  for (const line of head) {
    const s = line.trim();
    const sq = squash(s);
    if (sq.length < 2 || sq.length > 30) continue;
    if (/TEL|電話|領収|レシート|〒|\d{2,4}-\d{2,4}-\d{3,4}|http|www|登録番号/.test(sq)) continue;
    const letters = (sq.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}A-Za-z]/gu) || []).length;
    const digits = (sq.match(/\d/g) || []).length;
    if (letters >= 2 && letters >= digits * 2) {
      return s.replace(/\s{2,}/g, ' ').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}）)]+$/gu, '');
    }
  }
  return null;
}

export function parseReceipt(text, today = new Date()) {
  const lines = FULL_TO_HALF(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const total = findTotal(lines);
  const date = findDate(lines, today);
  const store = findStore(lines);
  return {
    amount: total ? total.value : null,
    amountSure: Boolean(total && total.sure),
    date,
    store,
  };
}
