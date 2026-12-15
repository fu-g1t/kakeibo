// 定期支出（毎月定額）の支払日の計算。日付は 'YYYY-MM-DD' の文字列で扱う。

const pad = (n) => String(n).padStart(2, '0');

export function ymd(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function monthKey(y, m) {
  return `${y}-${pad(m)}`;
}

function lastDay(y, m) {
  return new Date(y, m, 0).getDate();
}

// その月の支払日。31日指定で30日までの月なら月末にする。
export function payDateIn(y, m, day) {
  return `${y}-${pad(m)}-${pad(Math.min(day, lastDay(y, m)))}`;
}

// 'YYYY-MM' を1か月進める
function nextMonth(key) {
  let [y, m] = key.split('-').map(Number);
  m += 1;
  if (m > 12) { m = 1; y += 1; }
  return monthKey(y, m);
}

// 定期支出 r について、まだ登録していない月のうち、支払日が今日までに来たものを返す。
// r.doneThrough: 処理済みの最後の月 'YYYY-MM'（なければ開始月の前から）
export function dueEntries(r, today) {
  const out = [];
  const todayStr = typeof today === 'string' ? today : ymd(today);
  let key = r.doneThrough ? nextMonth(r.doneThrough) : r.startDate.slice(0, 7);
  const lastKey = todayStr.slice(0, 7);
  let processedThrough = r.doneThrough || null;
  while (key <= lastKey) {
    const [y, m] = key.split('-').map(Number);
    const date = payDateIn(y, m, r.day);
    if (date > todayStr) break; // 今月の支払日がまだ来ていない
    if (r.endDate && date > r.endDate) { processedThrough = key; key = nextMonth(key); continue; }
    if (date >= r.startDate) out.push({ month: key, date });
    processedThrough = key;
    key = nextMonth(key);
  }
  return { entries: out, doneThrough: processedThrough };
}

// 次回の支払予定日（なければ null）
export function nextPayDate(r, today) {
  const todayStr = typeof today === 'string' ? today : ymd(today);
  let key = r.doneThrough ? nextMonth(r.doneThrough) : r.startDate.slice(0, 7);
  for (let i = 0; i < 36; i++) {
    const [y, m] = key.split('-').map(Number);
    const date = payDateIn(y, m, r.day);
    if (r.endDate && date > r.endDate) return null;
    if (date >= r.startDate && date > todayStr) return date;
    if (date >= r.startDate && date <= todayStr && !r.doneThrough) return date;
    key = nextMonth(key);
  }
  return null;
}
