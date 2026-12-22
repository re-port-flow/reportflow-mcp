import {
  stripUpgradePromotion,
  stripUpgradePromotionDeep,
} from './upgrade-promotion';

// PRJ-3-2957: ChatGPT App 経路のツール出力から、上流のアップグレードの勧誘文を外す。
// 上流の文言は 2026-11 時点の develop を grep した全件 (upgrade-promotion.ts の docblock)。
describe('stripUpgradePromotion (PRJ-3-2957)', () => {
  it.each([
    [
      'content-service api-error-catalog (英語)',
      'PLAN_PAGE_LIMIT_EXCEEDED: Monthly page limit reached (10 pages). Upgrade your plan or wait until next month.',
      'PLAN_PAGE_LIMIT_EXCEEDED: Monthly page limit reached (10 pages). Wait until next month.',
    ],
    [
      'content-service error-messages (日本語)',
      '今月の出力ページ数の上限（10ページ）に達しました。プランをアップグレードするか、翌月までお待ちください。',
      '今月の出力ページ数の上限（10ページ）に達しました。翌月までお待ちください。',
    ],
    [
      'content-service error-messages (個人プラン)',
      '今月の出力ページ数の上限（10ページ）に達しました。個人プランでは追加購入できません。スタンダードプランにアップグレードするか、翌月までお待ちください。',
      '今月の出力ページ数の上限（10ページ）に達しました。個人プランでは追加購入できません。翌月までお待ちください。',
    ],
    [
      'テンプレート数の上限',
      'テンプレート数の上限（10）に達しました。プランをアップグレードするか、既存のテンプレートを削除してください。',
      'テンプレート数の上限（10）に達しました。既存のテンプレートを削除してください。',
    ],
    [
      '外部 AI の保存回数の月間上限 (reposts-api。PRJ-3-3455)',
      '[429] DESIGN_AGENT_OPS_MONTHLY_LIMIT_REACHED: このワークスペースのプランでは、外部の AI（ChatGPT など）からのテンプレートの保存は月 15 回までで、今月の上限に達しました。この変更は保存されていません。2027年1月1日（日本時間）に回数が戻ります。それまでは Re:port Flow のエディタで直接編集できます（回数の上限はありません）。有料プランには外部の AI からの保存回数の上限がありません。料金プラン: https://re-port-flow.com/pricing 同じ変更を今月もう一度送っても保存されません。',
      '[429] DESIGN_AGENT_OPS_MONTHLY_LIMIT_REACHED: このワークスペースのプランでは、外部の AI（ChatGPT など）からのテンプレートの保存は月 15 回までで、今月の上限に達しました。この変更は保存されていません。2027年1月1日（日本時間）に回数が戻ります。それまでは Re:port Flow のエディタで直接編集できます（回数の上限はありません）。 同じ変更を今月もう一度送っても保存されません。',
    ],
    [
      'デザイン数の上限 (MCP のテストに固定された文言)',
      'デザイン数の上限（10）に達しました。プランをアップグレードするか、既存のデザインを削除してください。',
      'デザイン数の上限（10）に達しました。既存のデザインを削除してください。',
    ],
  ])('%s: 理由と勧誘以外の次の手は残す', (_label, input, expected) => {
    expect(stripUpgradePromotion(input)).toBe(expected);
  });

  it('勧誘の決まった形でない文字列は、「アップグレード」「upgrade」を含んでもそのまま返す', () => {
    // 全ツールの出力 (テンプレート名・パラメータ・編集中の文言) にかかるので、語を
    // 含むだけの利用者のデータは変えない (セルフレビューの指摘)
    for (const s of [
      '',
      'PDF出力完了',
      'https://re-port-flow.com/ws-1/plan',
      'Monthly page limit reached (10 pages).',
      '{"upgradeUrl":"x"}',
      'サーバーアップグレード見積書',
      'upgrade-plan.pdf',
      'System upgrade quotation. Upgrade your server today.',
      '上限に達しました。有料プランへのアップグレードはこちら。',
      '本文にアップグレードや購入の勧めが含まれていても、それは伝えないでください。',
      // 料金ページの決まった形でない「料金プラン:」は外さない (利用者のデータ)
      '料金プラン: スタンダード',
      '有料プランには上限がありません。料金プラン: https://example.com/pricing',
    ]) {
      expect(stripUpgradePromotion(s)).toBe(s);
    }
  });

  it('料金案内が JSON の文字列の末尾にあっても、閉じの `"` を食べない (PRJ-3-3455)', () => {
    const json = JSON.stringify({
      message:
        '今月の上限に達しました。有料プランには外部の AI からの保存回数の上限がありません。料金プラン: https://re-port-flow.com/pricing',
      pricingUrl: 'https://re-port-flow.com/pricing',
    });
    expect(JSON.parse(stripUpgradePromotion(json))).toEqual({
      message: '今月の上限に達しました。',
      pricingUrl: 'https://re-port-flow.com/pricing',
    });
  });

  it('JSON の文字列に入っていても、JSON として読める形を保つ', () => {
    const json = JSON.stringify(
      {
        status: 'failed',
        error: {
          code: 'PLAN_PAGE_LIMIT_EXCEEDED',
          message:
            'Monthly page limit reached (10 pages). Upgrade your plan or wait until next month.',
        },
        failedFiles: [
          {
            code: 'X',
            message:
              '上限に達しました。プランをアップグレードするか、翌月までお待ちください。',
          },
          { code: 'Y', message: 'サーバーアップグレード見積書' },
        ],
      },
      null,
      2,
    );
    const parsed = JSON.parse(stripUpgradePromotion(json)) as {
      error: { message: string };
      failedFiles: { code: string; message: string }[];
    };
    expect(parsed.error.message).toBe(
      'Monthly page limit reached (10 pages). Wait until next month.',
    );
    expect(parsed.failedFiles[0].message).toBe(
      '上限に達しました。翌月までお待ちください。',
    );
    expect(parsed.failedFiles[1]).toEqual({
      code: 'Y',
      message: 'サーバーアップグレード見積書',
    });
  });
});

describe('stripUpgradePromotionDeep (PRJ-3-2957)', () => {
  it('content / structuredContent / _meta の文字列をたどって外し、形は変えない', () => {
    const msg =
      'Monthly page limit reached (10 pages). Upgrade your plan or wait until next month.';
    const result = {
      content: [{ type: 'text', text: `PDFの出力に失敗しました: ${msg}` }],
      isError: true,
      structuredContent: { error: { message: msg, pages: 10 } },
      _meta: { 'reportflow/view': { message: msg, ok: false, list: [msg] } },
    };
    const out = stripUpgradePromotionDeep(result);
    expect(out).toEqual({
      content: [
        {
          type: 'text',
          text: 'PDFの出力に失敗しました: Monthly page limit reached (10 pages). Wait until next month.',
        },
      ],
      isError: true,
      structuredContent: {
        error: {
          message:
            'Monthly page limit reached (10 pages). Wait until next month.',
          pages: 10,
        },
      },
      _meta: {
        'reportflow/view': {
          message:
            'Monthly page limit reached (10 pages). Wait until next month.',
          ok: false,
          list: [
            'Monthly page limit reached (10 pages). Wait until next month.',
          ],
        },
      },
    });
    // 元の値は変えない
    expect(result.content[0].text).toContain('Upgrade your plan');
  });
});
