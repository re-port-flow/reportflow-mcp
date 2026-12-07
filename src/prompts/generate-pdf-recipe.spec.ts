import {
  handleGeneratePdfPrompt,
  TRIAL_SAMPLE_EXCEPTION,
} from './generate-pdf-recipe.js';

describe('handleGeneratePdfPrompt', () => {
  it('uses provided designId in instructions', () => {
    const result = handleGeneratePdfPrompt({ designId: 'design-123' });
    expect(result.messages).toHaveLength(1);
    const text = result.messages[0].content.text;
    expect(text).toContain('design-123');
    expect(text).not.toContain('list_templates を呼んでデザイン一覧');
  });

  it('falls back to list_templates flow when designId omitted', () => {
    const result = handleGeneratePdfPrompt({});
    const text = result.messages[0].content.text;
    expect(text).toContain('list_templates');
    expect(text).toContain('get_design_parameters');
  });

  it('embeds description verbatim', () => {
    const result = handleGeneratePdfPrompt({
      description: '請求書、宛先A社、合計1万円',
    });
    expect(result.messages[0].content.text).toContain(
      '請求書、宛先A社、合計1万円',
    );
  });

  it('mentions outputDir when provided, else tells Claude to omit', () => {
    const withDir = handleGeneratePdfPrompt({ outputDir: './out' });
    expect(withDir.messages[0].content.text).toContain('./out');

    const without = handleGeneratePdfPrompt({});
    expect(without.messages[0].content.text).toContain(
      'ユーザーが明示した場合のみ',
    );
  });

  // PRJ-3-2717: 値を尋ねるときにサンプルという選択肢を添える文を、要件の有無どちらの分岐にも入れる
  it.each([
    ['要件あり', { description: '請求書を試しに作りたい' }],
    ['要件なし', {}],
  ])('%s: サンプルを選択肢として添える文を含む', (_label, input) => {
    const text = handleGeneratePdfPrompt(input).messages[0].content.text;
    expect(text).toContain(TRIAL_SAMPLE_EXCEPTION);
  });

  it('サンプルは選択肢として添えるだけで、利用者が選んだときに限り作る', () => {
    expect(TRIAL_SAMPLE_EXCEPTION).toContain(
      'ユーザーに値を尋ねるときは、同じ返答の中で',
    );
    expect(TRIAL_SAMPLE_EXCEPTION).toContain('選択肢として添え');
    expect(TRIAL_SAMPLE_EXCEPTION).toContain('聞き返しを 1 回にまとめること');
    expect(TRIAL_SAMPLE_EXCEPTION).toContain('ユーザーが選んだときに限り作り');
    // #216 で入れた「聞き返さずに作る」は撤回 (kobori 判断)
    expect(TRIAL_SAMPLE_EXCEPTION).not.toContain('聞き返さずに');
  });

  it('サンプルを作ったときは、PDF 1 件・サンプルとページ消費の明記・作り直しを伝える（義務の形）', () => {
    expect(TRIAL_SAMPLE_EXCEPTION).toContain('PDF を 1 件だけ');
    expect(TRIAL_SAMPLE_EXCEPTION).toContain('出力ページを消費したこと');
    expect(TRIAL_SAMPLE_EXCEPTION).toContain('複数ページになり');
    expect(TRIAL_SAMPLE_EXCEPTION).toContain('サンプルであること、');
    expect(TRIAL_SAMPLE_EXCEPTION).toContain('を明記');
    expect(TRIAL_SAMPLE_EXCEPTION).toMatch(/作り直すと伝えること。$/);
    expect(TRIAL_SAMPLE_EXCEPTION).not.toContain('伝えてよい');
    // 利用者に見える本文なので社内のチケット番号を入れない (PR #216 の指摘)
    expect(TRIAL_SAMPLE_EXCEPTION).not.toMatch(/PRJ-\d+-\d+/);
  });
});
