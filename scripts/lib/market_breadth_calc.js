// scripts/lib/market_breadth_calc.js
//
// 市場別・業種別の騰落集計と、時価総額ベースの寄与度に関する純粋関数（外部通信・ファイルI/Oなし）。
// scripts/market_breadth.js が利用する。ohlcv_resample.js と同じく、計算だけをここへ分離する。

export const MARKET_LABELS = ["プライム", "スタンダード", "グロース"];

// 既存の各モードと同じ方針：前日比 ±40% 超は株式分割・併合の疑いとして「比較不能」に分ける
export const SPLIT_SUSPECT_RATIO = 0.4;

// 寄与度は上位（押し上げ）・下位（押し下げ）をこの件数だけ保存する（画面側は先頭から必要な件数を使う）
export const CONTRIBUTORS_TOP_N = 10;

/** 集計結果の配列列の並び（markets / sectors の各行）。バックエンド app/market_breadth.py の ARCHIVE_COLUMNS と一致させること */
export const COLUMNS = ["up", "down", "flat", "unknown", "wret"];

function isPrice(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

const round2 = (v) => Math.round(v * 100) / 100;
const round3 = (v) => Math.round(v * 1000) / 1000;

/** 「プライム（内国株式）」等を 3 市場のラベルへ。ETF・REIT・PRO Market 等は null（集計対象外） */
export function normalizeMarket(segment) {
  if (typeof segment !== "string") return null;
  return MARKET_LABELS.find((label) => segment.startsWith(label)) ?? null;
}

/** 33業種区分の欠損（空・"-"）は null */
export function normalizeSector(value) {
  if (typeof value !== "string") return null;
  const v = value.trim();
  return v === "" || v === "-" ? null : v;
}

/** "up" / "down" / "flat"。終値が不正、または分割・併合の疑いは null（比較不能） */
export function judgeChange(prev, close) {
  if (!isPrice(prev) || !isPrice(close)) return null;
  if (Math.abs(close / prev - 1) > SPLIT_SUSPECT_RATIO) return null;
  const diff = Math.round((close - prev) * 1e6) / 1e6;
  return diff > 0 ? "up" : diff < 0 ? "down" : "flat";
}

/**
 * entries: { code, market, sector, prev, close, prevCap, cap } の配列を keyFn(entry) の値ごとに集計する。
 * 戻り値: { キー: [値上がり, 値下がり, 変わらず, 比較不能, 時価総額加重騰落率(%)|null] }（並びは COLUMNS）
 * 時価総額加重騰落率は、比較可能で発行済株式数がある銘柄だけで (当日時価総額 ÷ 基準日時価総額 − 1) を求める。
 */
export function aggregateBreadth(entries, keyFn) {
  const buckets = new Map();
  for (const e of entries) {
    const key = keyFn(e);
    if (key == null) continue;
    if (!buckets.has(key)) buckets.set(key, { up: 0, down: 0, flat: 0, unknown: 0, capPrev: 0, capNow: 0 });
    const b = buckets.get(key);
    const state = judgeChange(e.prev, e.close);
    if (state === null) { b.unknown++; continue; }
    b[state]++;
    if (e.prevCap != null && e.cap != null) { b.capPrev += e.prevCap; b.capNow += e.cap; }
  }
  const out = {};
  for (const [key, b] of buckets) {
    const wret = b.capPrev > 0 ? round2((b.capNow / b.capPrev - 1) * 100) : null;
    out[key] = [b.up, b.down, b.flat, b.unknown, wret];
  }
  return out;
}

/**
 * 市場ごとの寄与度（時価総額ベース）。各銘柄の時価総額の増減を、基準日の市場全体の時価総額で割った値（%ポイント）。
 * 全銘柄の寄与度の合計は、その市場の時価総額加重騰落率（aggregateBreadth の wret）と一致する。
 * 比較不能・発行済株式数なしの銘柄は、分子・分母のどちらにも含めない。
 * 戻り値: { 市場: { total_pct, top_up: [[コード, 銘柄名, 寄与度]], top_down: [...] } }
 * 個々の銘柄の寄与度は小数3桁（上位銘柄でも 0.01%ポイント未満になり得るため、2桁では丸め誤差が相対的に大きい）。
 * total_pct は加重騰落率（wret）と同じ小数2桁。
 */
export function calcMarketContributions(entries, names = {}, topN = CONTRIBUTORS_TOP_N) {
  const groups = new Map();
  for (const e of entries) {
    if (e.market == null || judgeChange(e.prev, e.close) === null) continue;
    if (e.prevCap == null || e.cap == null) continue;
    if (!groups.has(e.market)) groups.set(e.market, { capPrev: 0, items: [] });
    const g = groups.get(e.market);
    g.capPrev += e.prevCap;
    g.items.push({ code: e.code, delta: e.cap - e.prevCap });
  }
  const out = {};
  for (const [market, g] of groups) {
    if (g.capPrev <= 0) continue;
    const rows = g.items.map((i) => ({ code: i.code, pct: (i.delta / g.capPrev) * 100 }));
    const toRow = (r) => [r.code, names[r.code] ?? null, round3(r.pct)];
    out[market] = {
      total_pct: round2(rows.reduce((s, r) => s + r.pct, 0)),
      top_up: rows.filter((r) => r.pct > 0).sort((a, b) => b.pct - a.pct).slice(0, topN).map(toRow),
      top_down: rows.filter((r) => r.pct < 0).sort((a, b) => a.pct - b.pct).slice(0, topN).map(toRow),
    };
  }
  return out;
}

// ---- 期間の基準日 ------------------------------------------------------

/**
 * 営業日一覧（昇順 YYYYMMDD）から、target に対する各足の基準日を返す。
 *   1d  : 直前の営業日
 *   1wk : 前週（月〜日の週）の最終営業日。週の途中日は「今週ここまで」の騰落になる
 *   1mo : 前月の最終営業日。月の途中日は「今月ここまで」の騰落になる
 * 該当が無ければ null（アーカイブの先頭付近）。
 */
export function resolveBaseDates(dates, target) {
  const t = new Date(Date.UTC(+target.slice(0, 4), +target.slice(4, 6) - 1, +target.slice(6, 8)));
  const mondayOffset = (t.getUTCDay() + 6) % 7;
  t.setUTCDate(t.getUTCDate() - mondayOffset);
  const mondayKey = t.toISOString().slice(0, 10).replace(/-/g, "");
  const monthStart = target.slice(0, 6) + "01";
  const lastBefore = (limit) => {
    let found = null;
    for (const d of dates) if (d < limit) found = d;
    return found;
  };
  return {
    "1d": lastBefore(target),
    "1wk": lastBefore(mondayKey),
    "1mo": lastBefore(monthStart),
  };
}
