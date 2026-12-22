import type { DesignOpsBatch, DesignOpsPngPage } from '../design-ops-client.js';

/**
 * 変更案のプレビューで、どのページを描画し、どのページの画像を載せるかを決める（PRJ-3-3211）。
 *
 * 以前は先頭から 3 ページを描画し、結果の大きさの予算に収まる分だけを先頭から載せていた。
 * 背景画像のある帳票は 1 ページで予算の大半を使うので、載るのは 1 ページ目だけになり、
 * 2 ページ目以降を変えた変更案でも、画面とモデルには変わっていない 1 ページ目しか出なかった
 * （2026-12-08 本番の ChatGPT で「残り 2 ページは大きすぎるため表示していません」を確認）。
 * 4 ページ目以降を変えた変更案は、そもそも描画されていなかった。
 *
 * 変更するページが分かるときは、そのページまで描画し、変更するページの画像を先に載せる。
 */

/** 描画するページ数の既定（変更するページが分からないとき）。先頭から描画する */
export const PROPOSAL_PREVIEW_DEFAULT_PAGES = 3;
/** API が受け付ける描画ページ数の上限（reposts-api の DTO が 1〜10） */
export const PROPOSAL_PREVIEW_API_MAX_PAGES = 10;
/** 縮小して結果に載せる候補のページ数。変換（本番は 1/16 vCPU）の量をこれで抑える */
export const PROPOSAL_PREVIEW_CANDIDATE_PAGES = 3;

/**
 * ページの並び（数・順序）を変える操作。これがあると、適用前の state のページ順と描画結果の
 * ページ番号が対応しないので、変更するページを決められない
 */
const PAGE_STRUCTURE_KINDS = new Set([
  'add_page',
  'duplicate_page',
  'delete_page',
  'move_page',
]);

/**
 * batch が変えるページの番号（1 始まり・昇順）。決められないときは null。
 * - ページの並びを変える操作がある
 * - pageId を持たない操作がある（パラメータの変更・固定領域は、どのページの見た目も変えうる）
 * - pageId が state に無い（$ref など）
 */
export const changedPageNumbers = (
  batch: DesignOpsBatch,
  statePageIds: readonly string[],
): number[] | null => {
  const numbers = new Set<number>();
  for (const op of batch.operations) {
    if (PAGE_STRUCTURE_KINDS.has(String(op.kind))) return null;
    const pageId = op.pageId;
    if (typeof pageId !== 'string') return null;
    const index = statePageIds.indexOf(pageId);
    if (index < 0) return null;
    numbers.add(index + 1);
  }
  if (numbers.size === 0) return null;
  return [...numbers].sort((a, b) => a - b);
};

/**
 * 描画するページ数。変更するページの最後まで（API の上限まで）。分からなければ既定。
 * 既定より少なくはしない: 1 ページ目の表に行を足すと 2 ページ目以降へあふれることがあり、
 * あふれた先も画像で確かめられるようにする
 */
export const proposalPreviewMaxPages = (changed: number[] | null): number =>
  changed === null
    ? PROPOSAL_PREVIEW_DEFAULT_PAGES
    : Math.min(
        PROPOSAL_PREVIEW_API_MAX_PAGES,
        Math.max(PROPOSAL_PREVIEW_DEFAULT_PAGES, ...changed),
      );

/**
 * 描画したページを、結果に載せたい順に並べる。変更するページ（昇順）を先に、残りを
 * ページ番号の昇順に並べる（縮小するのは先頭の `PROPOSAL_PREVIEW_CANDIDATE_PAGES` 件だけ）。
 *
 * 変更するページの番号は適用前の state のページ順なので、描画結果のページ数が state の
 * ページ数と同じとき（1 ページが 1 ページに描かれる）だけ使う。違えば（表があふれて
 * ページが増えたなど）番号の対応が分からないので、先頭から並べる。
 */
export const orderProposalPreviewPages = <T extends DesignOpsPngPage>(
  pages: readonly T[],
  changed: number[] | null,
  mapsOneToOne: boolean,
): T[] => {
  const ascending = [...pages].sort((a, b) => a.page - b.page);
  const first =
    changed !== null && mapsOneToOne
      ? ascending.filter((p) => changed.includes(p.page))
      : [];
  const rest = ascending.filter((p) => !first.includes(p));
  return [...first, ...rest];
};

/**
 * 変更するページのうち画像を載せられなかったページを、モデルとユーザーに伝える文。
 * 番号が対応しない（ページ数が変わった・間に別の編集が入った）ときは、変更するページが
 * 画像のどれに当たるかを確かめられていないと伝える（黙ると、変えたページを見ずに
 * 「適用」を案内できてしまう）。画面（ウィジェット）とモデルへの添付は件数の上限が違うので、
 * 画面に出ていてもモデルに添付していない変更ページは別に伝える。
 * 全部載ったとき・変更するページが分からないときは空文字
 */
export const missingChangedPagesNote = (
  changed: number[] | null,
  mapsOneToOne: boolean,
  shownPageNumbers: readonly number[],
  attachedPageNumbers: readonly number[],
  // モデルに画像をわざと付けない接続（Claude 向け。PRJ-3-3452）。画像は画面にだけある
  modelImagesOff = false,
): string => {
  if (changed === null) return '';
  if (!mapsOneToOne && modelImagesOff) {
    return `描画した画像のページ番号が適用前のページと対応するか確かめられないため（表のあふれ・プレビュー中の別の編集など）、変更するページ（適用前の ${changed.join('・')} ページ目）が画面に表示した画像のどれに当たるかは確かめられていません。ユーザーに画面で変更箇所を確かめてもらい、見つからなければ ReportFlow で開いて確かめるよう案内してください。`;
  }
  if (!mapsOneToOne) {
    return `描画した画像のページ番号が適用前のページと対応するか確かめられないため（表のあふれ・プレビュー中の別の編集など）、変更するページ（適用前の ${changed.join('・')} ページ目）が添付した画像のどれに当たるかは確かめられていません。画像で変更箇所が見つからなければ、そのページの見た目は確認できていないことをユーザーに伝え、ReportFlow で開いて確かめるよう案内してください。`;
  }
  const missing = changed.filter((n) => !shownPageNumbers.includes(n));
  const shownOnly = changed.filter(
    (n) => shownPageNumbers.includes(n) && !attachedPageNumbers.includes(n),
  );
  const notes: string[] = [];
  if (shownOnly.length > 0) {
    notes.push(
      `変更するページのうち ${shownOnly.join('・')} ページ目の画像は画面には表示していますが、あなたには添付していません。そのページの見た目はあなたが確認できていないので、ユーザーに画面の画像で確かめてもらうよう案内してください。`,
    );
  }
  if (missing.length > 0) {
    notes.push(
      `変更するページのうち ${missing.join('・')} ページ目の画像は載せられませんでした（大きさの上限、または描画できるのは先頭 ${PROPOSAL_PREVIEW_API_MAX_PAGES} ページまで）。そのページの見た目は確認できていないことをユーザーに伝え、ReportFlow で開いて確かめるよう案内してください。`,
    );
  }
  return notes.join(' ');
};

/**
 * 画面（ウィジェット）で利用者に見せる文。変更するページの画像を画面に載せられなかったとき、
 * または番号が対応せずどの画像か分からないときだけ。ウィジェットの「変更をプレビュー」は
 * 結果の本文を使わないので、モデル向けの注記（`missingChangedPagesNote`）とは別に
 * structuredContent で渡す。全部載ったとき・変更するページが分からないときは空文字
 */
export const unshownChangedPagesWidgetNote = (
  changed: number[] | null,
  mapsOneToOne: boolean,
  shownPageNumbers: readonly number[],
): string => {
  if (changed === null) return '';
  if (!mapsOneToOne) {
    return `画像のページ番号が変更前のページと対応するか確かめられないため（表のあふれ・プレビュー中の別の編集など）、変更するページ（変更前の ${changed.join('・')} ページ目）がどの画像に当たるかは分かりません。見当たらなければ ReportFlow で開いて確かめてください。`;
  }
  const missing = changed.filter((n) => !shownPageNumbers.includes(n));
  if (missing.length === 0) return '';
  return `変更するページのうち ${missing.join('・')} ページ目の画像はここに表示できません。ReportFlow で開いて確かめてください。`;
};
