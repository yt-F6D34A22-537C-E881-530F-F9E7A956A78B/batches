/**
 * market_breadth.js — market_breadth_YYYYMMDD.json 生成（市場別・業種別の騰落と、時価総額ベースの寄与度）
 *
 * 入力（いずれもリポジトリ内のローカルファイル。ohlcv は fetch.js が日次で生成したもの）:
 *   data/ohlcv/YYYYMM/ohlcv_YYYYMMDD.json  終値 c（分割未調整）
 *   data/data_j.xlsx                        市場・商品区分 / 33業種区分 / 銘柄名
 *   data/market_cap.json                    {コード: 発行済株式数}（加重騰落率・寄与度用。無くても動く）
 * 出力: data/market_breadth/YYYYMM/market_breadth_YYYYMMDD.json
 *
 * 実行:
 *   node scripts/market_breadth.js                      通常モード（ohlcv の最新日を生成・上書き）
 *   node scripts/market_breadth.js --date YYYYMMDD      単一日
 *   node scripts/market_breadth.js --from YYYYMMDD --to YYYYMMDD   期間（ohlcv に存在する日のみ）
 */
import fs from "fs";
import path from "path";
import xlsx from "xlsx";
import {
  MARKET_LABELS, COLUMNS, normalizeMarket, normalizeSector, aggregateBreadth,
  calcMarketContributions, resolveBaseDates,
} from "./lib/market_breadth_calc.js";

const OHLCV_ROOT = "data/ohlcv";
const OUT_ROOT = "data/market_breadth";
const PERIODS = ["1d", "1wk", "1mo"];
const DATE_RE = /^\d{8}$/;

// ---------------- 引数 ----------------
function parseArgs(argv) {
  const r = { date: null, from: null, to: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--date" && argv[i + 1]) r.date = argv[++i].trim();
    else if (argv[i] === "--from" && argv[i + 1]) r.from = argv[++i].trim();
    else if (argv[i] === "--to" && argv[i + 1]) r.to = argv[++i].trim();
  }
  return r;
}

function validateArgs({ date, from, to }) {
  const bad = (m) => { console.log(`ERROR: ${m}`); process.exit(1); };
  for (const [k, v] of [["--date", date], ["--from", from], ["--to", to]]) {
    if (v && !DATE_RE.test(v)) bad(`${k} の形式が不正です（YYYYMMDD）: ${v}`);
  }
  if (date && (from || to)) bad("--date と --from/--to は同時に指定できません。");
  if (Boolean(from) !== Boolean(to)) bad("--from と --to は両方指定してください。");
  if (from && from > to) bad(`--from（${from}）は --to（${to}）以前である必要があります。`);
}

// ---------------- 入力の読み込み ----------------
function listOhlcvDates() {
  if (!fs.existsSync(OHLCV_ROOT)) return [];
  const dates = [];
  for (const month of fs.readdirSync(OHLCV_ROOT)) {
    const dir = path.join(OHLCV_ROOT, month);
    if (!/^\d{6}$/.test(month) || !fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) {
      const m = f.match(/^ohlcv_(\d{8})\.json$/);
      if (m) dates.push(m[1]);
    }
  }
  return dates.sort();
}

const _ohlcvCache = new Map();
const OHLCV_CACHE_MAX = 8; // 期間モードでメモリが増え続けないよう、古い日付から捨てる
function loadOhlcv(date) {
  if (_ohlcvCache.has(date)) return _ohlcvCache.get(date);
  const file = path.join(OHLCV_ROOT, date.slice(0, 6), `ohlcv_${date}.json`);
  const data = JSON.parse(fs.readFileSync(file, "utf-8"));
  _ohlcvCache.set(date, data);
  if (_ohlcvCache.size > OHLCV_CACHE_MAX) _ohlcvCache.delete(_ohlcvCache.keys().next().value);
  return data;
}

function readJsonIfExists(file) {
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, "utf-8")); }
  catch (e) { console.log(`WARNING: ${file} を読み込めませんでした: ${e.message}`); return null; }
}

/** data_j.xlsx から集計対象（プライム／スタンダード／グロース）の銘柄と、全銘柄の銘柄名を取り出す */
function loadUniverse() {
  const sheet = xlsx.readFile("data/data_j.xlsx");
  const rows = xlsx.utils.sheet_to_json(sheet.Sheets[sheet.SheetNames[0]]);
  const universe = [];
  const names = {};
  for (const row of rows) {
    const code = String(row["コード"]).trim(); // 数値セル（1301）と文字列（130A）が混在するため文字列へ統一
    names[code] = row["銘柄名"] ?? null;
    const market = normalizeMarket(row["市場・商品区分"]);
    if (!market) continue;
    universe.push({ code, market, sector: normalizeSector(row["33業種区分"]) });
  }
  return { universe, names };
}

// ---------------- 生成 ----------------
function buildEntries(universe, nowData, baseData, shares) {
  const close = (d, code) => { const c = d?.[code]?.c; return typeof c === "number" ? c : null; };
  return universe.map((u) => {
    const prev = close(baseData, u.code);
    const cur = close(nowData, u.code);
    const sh = shares?.[u.code];
    return {
      code: u.code, market: u.market, sector: u.sector, prev, close: cur,
      prevCap: sh && prev ? sh * prev : null,
      cap: sh && cur ? sh * cur : null,
    };
  });
}

function buildPeriod(universe, names, nowData, baseData, shares) {
  const entries = buildEntries(universe, nowData, baseData, shares);
  const sectors = {};
  for (const market of MARKET_LABELS) {
    sectors[market] = aggregateBreadth(entries.filter((e) => e.market === market), (e) => e.sector);
  }
  return {
    markets: aggregateBreadth(entries, (e) => e.market),
    sectors,
    contributors: calcMarketContributions(entries, names),
  };
}

function generateForDate(target, ctx) {
  const bases = resolveBaseDates(ctx.dates, target);
  const nowData = loadOhlcv(target);
  const periods = {};
  for (const p of PERIODS) {
    const base = bases[p];
    periods[p] = base ? { base_date: base, ...buildPeriod(ctx.universe, ctx.names, nowData, loadOhlcv(base), ctx.shares) } : null;
  }
  const warnings = ctx.shares ? [] : ["market_cap.json が無いため、加重騰落率と寄与度は算出していません"];
  return { date: target, columns: COLUMNS, periods, warnings };
}

function writeArchive(result) {
  const dir = path.join(OUT_ROOT, result.date.slice(0, 6));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `market_breadth_${result.date}.json`);
  fs.writeFileSync(file, JSON.stringify(result));
  return file;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  validateArgs(args);

  const dates = listOhlcvDates();
  if (dates.length === 0) { console.log("ERROR: ohlcv が見つかりません。"); process.exit(1); }
  const targets = args.date ? [args.date]
    : args.from ? dates.filter((d) => d >= args.from && d <= args.to)
    : [dates[dates.length - 1]];
  const missing = targets.filter((d) => !dates.includes(d));
  if (missing.length) { console.log(`ERROR: ohlcv に存在しない日付です: ${missing.join(", ")}`); process.exit(1); }

  const { universe, names } = loadUniverse();
  const ctx = { dates, universe, names, shares: readJsonIfExists("data/market_cap.json") };
  console.log(`market_breadth: 対象 ${targets.length} 日 / 集計対象銘柄 ${universe.length}`);

  for (const target of targets) {
    const result = generateForDate(target, ctx);
    console.log(`  ${writeArchive(result)}`);
    // GitHub Actions 上では ::warning:: 注釈にして、実行結果の画面に表示する
    for (const w of result.warnings) {
      console.log(process.env.GITHUB_ACTIONS ? `::warning::market_breadth ${target}: ${w}` : `  WARNING: ${w}`);
    }
  }
}

main();
