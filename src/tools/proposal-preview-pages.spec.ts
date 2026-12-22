import {
  PROPOSAL_PREVIEW_API_MAX_PAGES,
  PROPOSAL_PREVIEW_DEFAULT_PAGES,
  changedPageNumbers,
  missingChangedPagesNote,
  orderProposalPreviewPages,
  proposalPreviewMaxPages,
  unshownChangedPagesWidgetNote,
} from './proposal-preview-pages';

const PAGES = ['p1', 'p2', 'p3', 'p4', 'p5'];
const batchOf = (...operations: Array<Record<string, unknown>>) => ({
  schemaVersion: 2 as const,
  operations,
});
const png = (page: number) => ({ page, pngBase64: `img${page}` });

describe('changedPageNumbers', () => {
  it('オブジェクトの操作の pageId から、変えるページの番号（昇順・重複なし）を返す', () => {
    expect(
      changedPageNumbers(
        batchOf(
          { kind: 'update_object', pageId: 'p3', objectId: 'o', patch: {} },
          { kind: 'delete_object', pageId: 'p1', objectId: 'o' },
          { kind: 'add_object', pageId: 'p3', objectType: 'text', props: {} },
        ),
        PAGES,
      ),
    ).toEqual([1, 3]);
  });

  it.each([
    ['add_page', { kind: 'add_page', ref: '$p', page: {} }],
    ['duplicate_page', { kind: 'duplicate_page', pageId: 'p2' }],
    ['delete_page', { kind: 'delete_page', pageId: 'p2' }],
    ['move_page', { kind: 'move_page', pageId: 'p2', afterPageId: null }],
  ])(
    'ページの並びを変える操作（%s）があれば決めない（適用前の番号と描画の番号が対応しない）',
    (_, op) => {
      expect(
        changedPageNumbers(
          batchOf(
            { kind: 'update_object', pageId: 'p1', objectId: 'o', patch: {} },
            op,
          ),
          PAGES,
        ),
      ).toBeNull();
    },
  );

  it.each([
    [
      'パラメータの変更',
      { kind: 'update_parameter', parameterId: 'x', patch: {} },
    ],
    ['固定領域', { kind: 'set_fixed_region', region: 'header', enabled: true }],
    [
      'state に無い pageId',
      { kind: 'update_object', pageId: '$new', objectId: 'o' },
    ],
  ])('%s があれば決めない（どのページの見た目も変えうる）', (_, op) => {
    expect(
      changedPageNumbers(
        batchOf(
          { kind: 'update_object', pageId: 'p1', objectId: 'o', patch: {} },
          op,
        ),
        PAGES,
      ),
    ).toBeNull();
  });

  it('操作が無ければ決めない', () => {
    expect(changedPageNumbers(batchOf(), PAGES)).toBeNull();
  });
});

describe('proposalPreviewMaxPages', () => {
  it('変えるページの最後まで描画する', () => {
    expect(proposalPreviewMaxPages([2, 5])).toBe(5);
  });

  it('既定（3 ページ）より少なくはしない（あふれた先も描く）', () => {
    expect(proposalPreviewMaxPages([1])).toBe(PROPOSAL_PREVIEW_DEFAULT_PAGES);
    expect(proposalPreviewMaxPages([2])).toBe(PROPOSAL_PREVIEW_DEFAULT_PAGES);
  });

  it('API の上限を超えない', () => {
    expect(proposalPreviewMaxPages([12])).toBe(PROPOSAL_PREVIEW_API_MAX_PAGES);
  });

  it('分からなければ既定（先頭から 3 ページ）', () => {
    expect(proposalPreviewMaxPages(null)).toBe(PROPOSAL_PREVIEW_DEFAULT_PAGES);
  });
});

describe('orderProposalPreviewPages', () => {
  const rendered = [png(1), png(2), png(3), png(4), png(5)];

  it('変えるページを先に、残りを昇順に並べる', () => {
    expect(
      orderProposalPreviewPages(rendered, [5, 3], true).map((p) => p.page),
    ).toEqual([3, 5, 1, 2, 4]);
  });

  it('描画結果のページ数が適用前と違う（番号が対応しない）なら先頭から並べる', () => {
    expect(
      orderProposalPreviewPages(rendered, [5], false).map((p) => p.page),
    ).toEqual([1, 2, 3, 4, 5]);
  });

  it('変えるページが分からなければ先頭から並べる', () => {
    expect(
      orderProposalPreviewPages(rendered, null, true).map((p) => p.page),
    ).toEqual([1, 2, 3, 4, 5]);
  });

  it('API が順不同で返しても、番号の昇順を基準にする', () => {
    expect(
      orderProposalPreviewPages([png(3), png(1), png(2)], [2], true).map(
        (p) => p.page,
      ),
    ).toEqual([2, 1, 3]);
  });
});

describe('missingChangedPagesNote', () => {
  it('変えるページの画像が載らなかったら、そのページ番号と確かめ方を伝える', () => {
    const note = missingChangedPagesNote([2, 4], true, [2, 1], [2, 1]);
    expect(note).toContain('4 ページ目の画像は載せられませんでした');
    expect(note).not.toContain('2・4');
    expect(note).toContain('ReportFlow で開いて');
  });

  it('全部載った・分からないときは何も足さない', () => {
    expect(missingChangedPagesNote([2], true, [2], [2])).toBe('');
    expect(missingChangedPagesNote(null, true, [], [])).toBe('');
    expect(missingChangedPagesNote(null, false, [], [])).toBe('');
  });

  it('画面に出ていてもモデルに添付していない変更ページは、画面で確かめてもらうよう伝える', () => {
    const note = missingChangedPagesNote(
      [1, 2, 3, 4, 6],
      true,
      [1, 2, 3, 4],
      [1, 2, 3],
    );
    expect(note).toContain(
      '4 ページ目の画像は画面には表示していますが、あなたには添付していません',
    );
    expect(note).toContain('6 ページ目の画像は載せられませんでした');
  });

  // PRJ-3-3452: Claude 向けの接続はモデルに画像を付けない。持っていない画像を前提に案内させない
  it('モデルに画像を付けない接続で番号が対応しないときは、画面の画像で確かめてもらうよう伝える', () => {
    const note = missingChangedPagesNote([3], false, [1, 2, 3], [], true);
    expect(note).toContain('適用前の 3 ページ目');
    expect(note).toContain('画面に表示した画像のどれに当たるか');
    expect(note).toContain('ユーザーに画面で変更箇所を確かめてもらい');
    expect(note).not.toContain('添付した画像');
  });

  it('番号が対応しない（ページ数が変わった等）ときは、変えたページを確かめられていないと伝える', () => {
    const note = missingChangedPagesNote([3], false, [1, 2, 3], [1, 2, 3]);
    expect(note).toContain('適用前の 3 ページ目');
    expect(note).toContain('確かめられていません');
    expect(note).toContain('ReportFlow で開いて');
  });
});

describe('unshownChangedPagesWidgetNote', () => {
  it('画面に載らなかった変更ページだけを伝える（添付の有無は画面には関係ない）', () => {
    expect(unshownChangedPagesWidgetNote([2, 5], true, [2, 1])).toContain(
      '5 ページ目の画像はここに表示できません',
    );
    expect(unshownChangedPagesWidgetNote([2], true, [2, 1])).toBe('');
    expect(unshownChangedPagesWidgetNote(null, true, [])).toBe('');
  });

  it('番号が対応しないときは、どの画像か分からないと伝える', () => {
    expect(unshownChangedPagesWidgetNote([3], false, [1, 2, 3])).toContain(
      '変更前の 3 ページ目',
    );
  });
});
