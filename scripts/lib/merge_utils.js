// scripts/lib/merge_utils.js
//
// 既存の出力ファイルへ、取得できなかった項目だけを補完するための共通処理。
// fetch.js・margin.js・heuristics.js が利用する。
import fs from "fs";

/** ワークフローの手動実行で「成功済みの値も取得し直す」が指定されたか */
export function isOverwriteRequested() {
  return process.env.OVERWRITE_EXISTING === "true";
}

/** JSON を読み込む。ファイルが無い・壊れている場合は null（呼び出し側で作り直す） */
export function readJsonOrNull(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    console.log(`WARNING: ${filePath} を読み込めないため作り直します: ${err.message}`);
    return null;
  }
}

/**
 * { コード: 値 } 形式の existing へ fetched を反映する。
 *   - existing に無いコードは追加する
 *   - existing の値が欠損で、fetched の値が正常なら置き換える
 *   - overwrite=true の場合は、fetched が正常な値なら成功済みの値も置き換える
 * 取得に失敗した値で、成功済みの値が消えることはない。
 *
 * @returns {{ merged: object, changed: number }} changed は追加・置換した件数
 */
export function mergeRecords(existing, fetched, { isMissing, overwrite = false }) {
  const merged = { ...existing };
  let changed = 0;
  for (const [code, value] of Object.entries(fetched)) {
    const current = merged[code];
    const take = current === undefined || (!isMissing(value) && (overwrite || isMissing(current)));
    if (!take) continue;
    merged[code] = value;
    changed++;
  }
  return { merged, changed };
}
