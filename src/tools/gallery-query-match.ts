/**
 * 公開テンプレートギャラリー検索 (`search_gallery_templates`) の検索語の照合 (PRJ-3-2725)。
 *
 * 経緯: 以前はクエリ全体を 1 つの文字列として `includes` で照合していたため、
 * 本番 (2026-10-12〜11-11) で次の 0 件が出ていた。
 * - `monthly report`: Monthly Sales Report のどこにも連続した "monthly report" が無い
 *   (語に分ければ当たる。Notion の分類表の (a))
 * - `quotation` / `resume`: 公開テンプレートが Estimate・見積もり／職務経歴書という
 *   別の語で載っている (分類表の (b))
 *
 * 方式 (kobori の判断、2026-11-11):
 * 1. 検索語を空白 (全角空白を含む) で語に分け、語ごとに照合する。
 *    **クエリ全体が丸ごと含まれるものは従来どおり必ず全語一致として扱う**
 *    (従来当たっていた検索を当たらなくしない)。
 * 2. 語ごとの照合では、下の `GALLERY_QUERY_SYNONYMS` に載っている語に限り、
 *    対応する語のどれかが含まれていても一致とする。
 * 3. 全語一致を先に返し、全語一致が 1 件も無いときだけ、一部の語に一致したものを
 *    「部分一致」として別枠で返す (返し方は search-gallery-templates.ts)。
 */

/**
 * 英語の検索語 → 公開テンプレートに実際に載っている語 の最小の対応表。
 *
 * **載せるのは、本番で 0 件になった検索語のうち「同義語・日英対応で直る」と
 * 分類した語 (Notion PRJ-3-2725 の分類表の (b)) だけ。** 対応表を広げるほど
 * 無関係な候補を返す余地が増えるので、語を足すときは本番の 0 件の実測と、
 * 公開テンプレートに無い需要 (分類 (c)) を誤って当てないことを
 * `gallery-query-match.spec.ts` で確かめてから足す。
 *
 * キーは小文字化した 1 語。値は haystack (小文字化済み) に部分一致で探す語。
 * 双方向にはしない (例: `見積` で検索したときに quotation を探す必要は無い。
 * 公開テンプレート側に quotation という語が無いため)。
 */
export const GALLERY_QUERY_SYNONYMS: Readonly<
  Record<string, readonly string[]>
> = {
  // Estimate / 見積もり (本番で 0 件 1 回 + 環境不明 1 回)
  quotation: ['estimate', '見積'],
  // エンジニア向け職務経歴書 (本番で 0 件 1 回。タグ・説明は日本語のみ)。
  // resume を職務経歴書に当てることは kobori の判断 (2026-11-11) に含まれる
  resume: ['職務経歴書'],
};

/**
 * 部分一致の根拠に数えない語 (PR #219 のレビュー指摘)。
 *
 * 語ごとの照合は部分文字列の `includes` なので、`pdf`・`template` のように公開
 * テンプレートの説明の大半に出てくる語や、`a`・`of` のような短い語が 1 つ一致した
 * だけで、無関係なテンプレートが「部分一致」の候補に入る (本番 8 件で `pdf letter` が
 * 5 件、`contract template` が 3 件の部分一致になっていた)。そうなると、該当テンプレートの
 * 無い検索で返していた全体の一覧 (`availableTemplates`) が、ラベル付きの無関係な候補に
 * 置き換わる。
 *
 * この一覧の語は、**全語一致ではほかに語があれば必須にしない** (`invoice pdf` は説明に
 * pdf の無い Invoice にも全語一致する。この一覧の語だけのクエリでは全語を必須にする)。
 * **部分一致の根拠にも数えない**。語を足すと全語一致が広がるので、本番の公開
 * テンプレートの説明の大半に出てくる語か (特定の書類の種類を表さないか) を確かめてから足す。
 */
export const PARTIAL_MATCH_IGNORED_TERMS: ReadonlySet<string> = new Set([
  // 公開テンプレートの説明に横断的に出てくる語 (書類の種類を表さない)
  'pdf',
  'template',
  'templates',
  'free',
  'テンプレート',
  '無料',
  // 英語の機能語
  'the',
  'and',
  'for',
  'with',
  'a',
  'an',
  'of',
  'to',
  'in',
  'on',
]);

/**
 * 部分一致の根拠にしてよい語か。次の語は除く。
 * - 英数字だけの 2 文字以下の語 (`a`・`of`・`to` など)
 * - 文字種を問わず 1 文字の語 (`の`・`と`・`書` など。日本語の公開テンプレートの説明の
 *   ほぼすべてに含まれる。PR #219 のレビュー指摘)
 * - `PARTIAL_MATCH_IGNORED_TERMS`
 *
 * 日本語の 2 文字の語 (`請求`・`見積` など) は書類の種類を表すので除かない。
 */
export const countsForPartialMatch = (term: string): boolean =>
  !PARTIAL_MATCH_IGNORED_TERMS.has(term) &&
  [...term].length > 1 &&
  !isShortAsciiTerm(term);

/** 英数字・記号 (ASCII) だけの 2 文字以下の語 (`a`・`of`・`hr`・`it` など)。 */
function isShortAsciiTerm(term: string): boolean {
  return /^[\x21-\x7e]+$/u.test(term) && term.length <= 2;
}

/** 照合に使う文字列を持つ項目 (GalleryTemplateItem の該当フィールド)。 */
export type GalleryMatchTarget = {
  title: string;
  description: string | null;
  category: string | null;
  slug: string;
  tags: string[] | null;
};

export type GalleryQueryMatch =
  /** すべての語に一致した (またはクエリ全体が丸ごと含まれていた) */
  | { kind: 'all' }
  /**
   * 一部の語だけに一致した。`matchedTerms` は一致した語**すべて** (汎用語・短い語を
   * 含む) をクエリ中の順に並べたもの。応答では `queryTerms` との差が「一致しなかった語」
   * と読まれるので、根拠に数えない語も消さずに載せる (PR #219 のレビュー指摘)。
   * `significantTermCount` は部分一致の根拠に数える語 (`countsForPartialMatch`) の数で、
   * 並べ替えに使う (汎用語の一致で順位を上げない)
   */
  | { kind: 'partial'; matchedTerms: string[]; significantTermCount: number }
  | { kind: 'none' };

/**
 * 検索語を語に分ける。trim + 小文字化したうえで空白 (全角空白を含む `\s`) で分割し、
 * 重複を除く。空文字のクエリは語 0 個になる。
 */
export const splitQueryTerms = (normalizedQuery: string): string[] => [
  ...new Set(normalizedQuery.split(/\s+/u).filter((term) => term !== '')),
];

/**
 * 語ごとの照合に使うフィールド。**slug は入れない** (PR #219 のレビュー指摘)。
 * slug はランダムな ID (例: `0eXMkplQOGAWF0aI`) で、複数語のクエリの 1 語が偶然
 * 含まれただけで部分一致になり、無関係な候補が `availableTemplates` を置き換える。
 * slug はクエリ全体の丸ごと一致 (従来の判定) では引き続き照合する。
 */
const toTextHaystacks = (item: GalleryMatchTarget): string[] =>
  [
    item.title,
    item.description,
    item.category,
    ...(Array.isArray(item.tags) ? item.tags : []),
  ]
    // API レスポンスは実行時には未検証のため、文字列以外 (null / 欠損) は
    // 落として比較する (クラッシュを「未到達」エラーに誤分類しない)
    .filter((h): h is string => typeof h === 'string')
    .map((h) => h.toLowerCase());

/**
 * 対応表は**自身のプロパティだけ**を引く (PR #219 のレビュー指摘)。素の添字で引くと
 * `constructor` / `__proto__` のような語で継承プロパティ (関数や Object.prototype) が
 * 返り、展開で TypeError になって検索全体が「到達できませんでした」に化ける。
 */
const synonymsOf = (term: string): readonly string[] =>
  Object.hasOwn(GALLERY_QUERY_SYNONYMS, term)
    ? GALLERY_QUERY_SYNONYMS[term]
    : [];

/**
 * 1 語の照合。基本は部分文字列の `includes` だが、**英数字だけの短い語は、haystack の
 * ASCII 英数字の連なりと完全一致するかで見る** (PR #219 のレビュー指摘)。
 * 部分文字列のままだと `it` が "profit" に、`hr` が "three" に含まれ、`it report` が
 * Monthly Sales Report に全語一致して IT 報告書の需要が「当たった」と記録される。
 * 区切りを「文字・数字以外」にすると、日本語に空白なしで続く `自己PR`・`A4サイズ` の
 * `pr`・`a4` が切り出せないので、ASCII 英数字の連なりで切り出す。
 */
const termMatches = (haystacks: string[], term: string): boolean => {
  if (/^[a-z0-9]{1,2}$/u.test(term))
    return haystacks.some((h) =>
      (h.match(/[a-z0-9]+/gu) ?? ([] as string[])).includes(term),
    );
  const candidates = [term, ...synonymsOf(term)];
  return haystacks.some((h) => candidates.some((c) => h.includes(c)));
};

/**
 * 1 件のテンプレートが検索語にどう一致するか。
 *
 * @param normalizedQuery trim + 小文字化済みのクエリ
 * @param terms `splitQueryTerms(normalizedQuery)` の結果 (呼び出し側で 1 回だけ作る)
 */
export const matchGalleryQuery = (
  item: GalleryMatchTarget,
  normalizedQuery: string,
  terms: readonly string[],
): GalleryQueryMatch => {
  const haystacks = toTextHaystacks(item);
  // 従来の判定 (クエリ全体の丸ごと一致。slug を含む) で当たるものは必ず全語一致にする。
  // 空クエリ (`''`) もここで全件に一致する (従来どおり)
  if (
    [...haystacks, item.slug].some(
      (h) => typeof h === 'string' && h.toLowerCase().includes(normalizedQuery),
    )
  )
    return { kind: 'all' };
  const matchedTerms = terms.filter((term) => termMatches(haystacks, term));
  // 全語一致で必須にしないのは、明示した汎用語 (`PARTIAL_MATCH_IGNORED_TERMS`) だけ
  // (PR #219 のレビュー指摘)。必須にすると、AI がよく付ける `template` / `pdf` を足した
  // だけの `resume template` が、説明に "template" の無い職務経歴書に対して部分一致へ
  // 落ち、直したはずの需要が未充足のまま残る。
  //
  // **短い語 (`hr`・`jp`・`it` など) は必須のまま。** 条件を絞るための語で、黙って
  // 無視すると `hr report` が Monthly Sales Report に全語一致し、需要が「当たった」と
  // 記録される (短い語の除外は部分一致の根拠の判定でだけ使う)。
  // 汎用語しか無いクエリ (`pdf template` など) は、従来どおり全語を必須にする
  const nonGenericTerms = terms.filter(
    (term) => !PARTIAL_MATCH_IGNORED_TERMS.has(term),
  );
  const requiredTerms = nonGenericTerms.length > 0 ? nonGenericTerms : terms;
  if (
    requiredTerms.length > 0 &&
    requiredTerms.every((term) => matchedTerms.includes(term))
  )
    return { kind: 'all' };
  // 部分一致は、汎用語・短い語以外の語が 1 つ以上一致したときだけ
  const significantTermCount = matchedTerms.filter(
    countsForPartialMatch,
  ).length;
  if (significantTermCount === 0) return { kind: 'none' };
  return { kind: 'partial', matchedTerms, significantTermCount };
};
