import {
  countsForPartialMatch,
  GALLERY_QUERY_SYNONYMS,
  GalleryMatchTarget,
  matchGalleryQuery,
  splitQueryTerms,
} from './gallery-query-match';

const target = (over: Partial<GalleryMatchTarget>): GalleryMatchTarget => ({
  title: '',
  description: null,
  category: null,
  slug: 'slug-x',
  tags: [],
  ...over,
});

const match = (item: GalleryMatchTarget, query: string) => {
  const q = query.trim().toLowerCase();
  return matchGalleryQuery(item, q, splitQueryTerms(q));
};

describe('splitQueryTerms', () => {
  it('半角・全角・連続の空白で分け、重複を除く', () => {
    expect(splitQueryTerms('monthly　 report  monthly')).toEqual([
      'monthly',
      'report',
    ]);
  });

  it('空文字は語 0 個', () => {
    expect(splitQueryTerms('')).toEqual([]);
  });
});

describe('matchGalleryQuery', () => {
  it('クエリ全体が丸ごと含まれるものは全語一致にする（従来の判定で当たるものは必ず当てる）', () => {
    expect(match(target({ title: 'x a-b c y' }), 'a-b c')).toEqual({
      kind: 'all',
    });
  });

  it('空クエリは従来どおり全件に一致する', () => {
    expect(match(target({ title: 'anything' }), '   ')).toEqual({
      kind: 'all',
    });
  });

  it('語が別のフィールドに分かれていても、すべての語に一致すれば全語一致', () => {
    expect(
      match(
        target({ title: 'Sales', tags: ['Monthly'], category: 'report' }),
        'monthly report',
      ),
    ).toEqual({ kind: 'all' });
  });

  it('一部の語だけに一致したときは部分一致で、一致した語をクエリ中の順に返す', () => {
    expect(
      match(
        target({ title: 'Report', tags: ['sales'] }),
        'technical sales report',
      ),
    ).toEqual({
      kind: 'partial',
      matchedTerms: ['sales', 'report'],
      significantTermCount: 2,
    });
  });

  it('どの語にも一致しなければ none', () => {
    expect(match(target({ title: '請求書' }), 'letter')).toEqual({
      kind: 'none',
    });
  });

  it('同義語は対応表のキーと完全に同じ語のときだけ効く（語の一部では効かない）', () => {
    const estimate = target({ title: 'Estimate' });
    expect(match(estimate, 'quotation')).toEqual({ kind: 'all' });
    // "quotations" は対応表のキーではない
    expect(match(estimate, 'quotations')).toEqual({ kind: 'none' });
  });

  it('null / 文字列以外のフィールドがあってもクラッシュしない', () => {
    const broken = {
      title: 'Invoice',
      description: null,
      category: null,
      slug: 'a',
      tags: null,
    } as GalleryMatchTarget;
    expect(match(broken, 'invoice')).toEqual({ kind: 'all' });
  });
});

describe('部分一致の根拠に数えない語（PR #219 のレビュー指摘）', () => {
  it('汎用語・短い語だけが一致したものは部分一致にしない', () => {
    const item = target({
      title: 'Invoice',
      description: 'Free invoice template — generate a PDF right away.',
      category: 'sales_transactions',
    });
    expect(match(item, 'pdf letter')).toEqual({ kind: 'none' });
    expect(match(item, 'contract template')).toEqual({ kind: 'none' });
    // `a` は category の sales_transactions に含まれる
    expect(match(item, 'a letter')).toEqual({ kind: 'none' });
  });

  // PR #219 のレビュー指摘（5 回目）: 汎用語は全語一致に必須ではない
  it('汎用語が一致しなくても、根拠に数える語がすべて一致すれば全語一致', () => {
    const resume = target({
      title: 'エンジニア向け職務経歴書',
      description: '職務経歴書テンプレート',
    });
    expect(match(resume, 'resume template')).toEqual({ kind: 'all' });
    expect(match(resume, 'resume pdf')).toEqual({ kind: 'all' });
    // 根拠に数える語が一致しなければ、汎用語だけの一致は none のまま
    expect(match(resume, 'letter template')).toEqual({ kind: 'none' });
  });

  // PR #219 のレビュー指摘（6 回目）: 短い語は条件を絞る語なので、全語一致では必須のまま
  it('短い語（hr・jp など）は全語一致に必須で、黙って無視しない', () => {
    expect(
      match(target({ title: 'Monthly Sales Report' }), 'hr report'),
    ).toEqual({
      kind: 'partial',
      matchedTerms: ['report'],
      significantTermCount: 1,
    });
    expect(
      match(target({ title: '労働者名簿', category: 'hr' }), 'hr 名簿'),
    ).toEqual({ kind: 'all' });
  });

  // PR #219 のレビュー指摘（7 回目）: 短い語は別の単語の一部には一致させない
  it('短い語は区切られた語として照合する（"profit" の it、"three" の hr には一致しない）', () => {
    const report = target({
      title: 'Monthly Sales Report',
      description: 'profit tracking for three regions',
    });
    expect(match(report, 'it report')).toEqual({
      kind: 'partial',
      matchedTerms: ['report'],
      significantTermCount: 1,
    });
    expect(match(report, 'hr report')).toEqual({
      kind: 'partial',
      matchedTerms: ['report'],
      significantTermCount: 1,
    });
    // 区切られた語としてなら一致する（tags の "IT"、category の "sales_transactions" の区切り）
    expect(
      match(
        target({ title: 'エンジニア向け職務経歴書', tags: ['IT'] }),
        'it 職務経歴書',
      ),
    ).toEqual({ kind: 'all' });
  });

  it('英語の機能語（a・of など）は全語一致に必須ではない', () => {
    expect(match(target({ title: 'Invoice' }), 'invoice of')).toEqual({
      kind: 'all',
    });
  });

  it('根拠に数える語が無いクエリは、従来どおり全語を必須にする', () => {
    const item = target({ title: 'Invoice', description: 'Free PDF' });
    expect(match(item, 'pdf template')).toEqual({ kind: 'none' });
    expect(match(item, 'free pdf')).toEqual({ kind: 'all' });
  });

  // PR #219 のレビュー指摘（8 回目）で名前と中身を実際の挙動に合わせた
  it('汎用語（pdf）は、説明に無くても全語一致を妨げない', () => {
    expect(
      match(
        target({ title: 'Invoice', description: 'invoice' }),
        'invoice pdf',
      ),
    ).toEqual({ kind: 'all' });
  });

  // PR #219 のレビュー指摘（8 回目）: 日本語に空白なしで続く短い英数字も語として照合する
  it('日本語に続く短い英数字（自己PR・A4サイズ）にも一致する', () => {
    expect(
      match(target({ description: '自己PR欄つき職務経歴書' }), 'pr 職務経歴書'),
    ).toEqual({ kind: 'all' });
    expect(
      match(target({ description: 'A4サイズの請求書' }), 'a4 請求書'),
    ).toEqual({ kind: 'all' });
    // "profit" の it には引き続き一致しない
    expect(match(target({ description: 'profit' }), 'it 請求書')).toEqual({
      kind: 'none',
    });
  });

  // 【期待値の変更 / PR #219 のレビュー指摘（4 回目）】686fd72 では汎用語を matchedTerms から
  // 除いていたが、応答の queryTerms との差が「一致しなかった語」と読まれ、一致した pdf が
  // 一致しなかったように見える。matchedTerms は一致した語をすべて載せ、根拠の判定と
  // 並べ替えには significantTermCount（汎用語を除いた数）を使う
  it('部分一致の matchedTerms は一致した語をすべて載せ、汎用語は significantTermCount に数えない', () => {
    expect(
      match(
        target({ title: 'Estimate', description: 'PDF estimate' }),
        'estimate pdf letter',
      ),
    ).toEqual({
      kind: 'partial',
      matchedTerms: ['estimate', 'pdf'],
      significantTermCount: 1,
    });
  });

  it.each([
    ['pdf', false],
    ['テンプレート', false],
    ['a', false],
    ['of', false],
    ['it', false],
    ['請求', true],
    ['見積', true],
    ['report', true],
    ['hr', false],
    ['の', false],
    ['書', false],
    ['見積もり', true],
  ])('countsForPartialMatch(%s) は %s', (term, expected) => {
    expect(countsForPartialMatch(term)).toBe(expected);
  });
});

describe('PR #219 のレビュー指摘（2 回目）', () => {
  it.each(['constructor', '__proto__', 'tostring', 'hasownproperty'])(
    'Object.prototype の名前の語（%s）でも例外にせず、対応表を引かない',
    (term) => {
      expect(() => match(target({ title: 'Invoice' }), term)).not.toThrow();
      expect(match(target({ title: 'Invoice' }), `${term} invoice`)).toEqual({
        kind: 'partial',
        matchedTerms: ['invoice'],
        significantTermCount: 1,
      });
    },
  );

  it('slug は語ごとの照合に使わない（ランダムな ID への偶然の一致で部分一致にしない）', () => {
    const item = target({ title: '請求書', slug: '0eXMkplQOGAWF0aI' });
    expect(match(item, 'xmk letter')).toEqual({ kind: 'none' });
  });

  it('slug もクエリ全体の丸ごと一致では従来どおり照合する', () => {
    const item = target({ title: '請求書', slug: '0eXMkplQOGAWF0aI' });
    expect(match(item, '0eXMkplQOGAWF0aI')).toEqual({ kind: 'all' });
  });
});

describe('日本語の 1 文字の語（PR #219 のレビュー指摘、3 回目）', () => {
  it('助詞などの 1 文字の語だけが一致したものは部分一致にしない', () => {
    expect(
      match(
        target({
          title: '請求書',
          description: '請求書の無料テンプレートです',
        }),
        '技術 の 報告書',
      ),
    ).toEqual({ kind: 'none' });
  });
});

describe('GALLERY_QUERY_SYNONYMS', () => {
  // 対応表を広げるほど無関係な候補を返す余地が増える。語を足すときは、本番の 0 件の
  // 実測（Notion PRJ-3-2725 の分類表の (b)）を根拠に、このテストも一緒に更新する
  it('本番の 0 件で分類 (b) とした語だけを持つ', () => {
    expect(GALLERY_QUERY_SYNONYMS).toEqual({
      quotation: ['estimate', '見積'],
      resume: ['職務経歴書'],
    });
  });

  it('キーと値はすべて小文字・空白なし（照合側は小文字化した 1 語で引く）', () => {
    for (const [key, values] of Object.entries(GALLERY_QUERY_SYNONYMS)) {
      for (const word of [key, ...values]) {
        expect(word).toBe(word.toLowerCase());
        expect(word).not.toMatch(/\s/u);
        expect(word).not.toBe('');
      }
    }
  });
});
