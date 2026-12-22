import {
  DESIGN_OPERATION_KINDS,
  DESIGN_OPERATION_QUICK_REFERENCE,
  designOperationRejectionHint,
  imageKeyHint,
} from './design-operation-guide.js';
import { previewDesignChangesTool } from './preview-design-changes.js';

// 2026-12-08 本番の ChatGPT の会話で実際に拒否された操作と、API の拒否理由（PRJ-3-3211）
describe('designOperationRejectionHint', () => {
  it('kind の代わりに type を書いたら、kind に書くことと正しい形を返す', () => {
    const hint = designOperationRejectionHint(
      { code: 'unknown_kind', message: '未知の操作 kind です: undefined' },
      { type: 'updateObject', pageId: 'p', objectId: 'o', patch: { x: 1 } },
    );
    expect(hint).toContain('"type" ではなく "kind"');
    expect(hint).toContain('"kind": "update_object"');
  });

  it.each([
    ['updateObject', 'update_object'],
    ['remove_object', 'delete_object'],
    ['bind_parameter', 'update_object'],
  ])('kind %s は %s の形を返す', (kind, expected) => {
    const hint = designOperationRejectionHint(
      { code: 'unknown_kind', message: `未知の操作 kind です: ${kind}` },
      { kind },
    );
    expect(hint).toContain(`この操作は ${expected} です`);
    expect(hint).toContain(`"kind": "${expected}"`);
    for (const k of DESIGN_OPERATION_KINDS) expect(hint).toContain(k);
  });

  it('登録した画像が期限切れなら、登録し直しと変更案の作り直しを案内する（PRJ-3-3371）', () => {
    const hint = designOperationRejectionHint(
      { code: 'image_asset_expired', message: '登録した画像が見つかりません' },
      { kind: 'update_page', pageId: 'p', patch: { image: 'k' } },
    );
    expect(hint).toContain('register_design_image で同じ画像を登録し直し');
  });

  // PRJ-3-3397: ChatGPT が添付のファイル名を背景画像に入れて拒否され、直し方が返らなかった
  it('asset_not_allowed には、register_design_image で登録して imageKey を使うよう返す', () => {
    const hint = designOperationRejectionHint(
      {
        code: 'asset_not_allowed',
        message:
          '背景画像 RL293-01.png はこの workspace で使える asset ではありません',
      },
      { kind: 'update_page', pageId: 'p', patch: { image: 'RL293-01.png' } },
      'rejected',
      true,
    );
    expect(hint).toContain('ファイル名は使えません');
    expect(hint).toContain('先に register_design_image で登録し');
    expect(hint).toContain('imageKey');
  });

  it('register_design_image を出さない環境では、そのツールを案内せずエディタへ案内する', () => {
    const hint = designOperationRejectionHint(
      { code: 'asset_not_allowed', message: 'x' },
      { kind: 'update_page', pageId: 'p', patch: { image: 'a.png' } },
      'rejected',
      false,
    );
    expect(hint).toContain('ファイル名は使えません');
    expect(hint).not.toContain('register_design_image');
    expect(hint).toContain('editorUrl');
  });

  it('ツールの説明の一覧に、画像キーにファイル名は使えないことを載せる', () => {
    expect(DESIGN_OPERATION_QUICK_REFERENCE).toContain('ファイル名は不可');
    expect(DESIGN_OPERATION_QUICK_REFERENCE).toContain(
      'ファイル名は使えません',
    );
  });

  it('imageKeyHint は登録が使えるかで案内を分ける', () => {
    expect(imageKeyHint(true)).toContain('register_design_image');
    expect(imageKeyHint(false)).not.toContain('register_design_image');
  });

  it('set_parameter は別名として扱わず、一覧だけを返す', () => {
    const hint = designOperationRejectionHint(
      { code: 'unknown_kind', message: '未知の操作 kind です: set_parameter' },
      { kind: 'set_parameter', parameterId: 'x', value: '1' },
    );
    expect(hint).toContain('使える kind');
    expect(hint).not.toContain('この操作は');
  });

  it('オブジェクトを指さずパラメータだけを指す bind_parameter は update_parameter を案内する', () => {
    const hint = designOperationRejectionHint(
      { code: 'unknown_kind', message: '未知の操作 kind です: bind_parameter' },
      { kind: 'bind_parameter', parameterId: 'x' },
    );
    expect(hint).toContain('この操作は update_parameter です');
    expect(hint).not.toContain('literalVariable');
  });

  it('bind_parameter には、パラメータを calculator で紐付ける方法も返す', () => {
    const hint = designOperationRejectionHint(
      { code: 'unknown_kind', message: '未知の操作 kind です: bind_parameter' },
      { kind: 'bind_parameter' },
    );
    expect(hint).toContain('"type": "literalVariable"');
  });

  it('add_object に object を書いたら、add_object の形（props）を返す', () => {
    const hint = designOperationRejectionHint(
      {
        code: 'invalid_field',
        message: 'add_object に未知のフィールドがあります: object',
      },
      { kind: 'add_object', object: {} },
    );
    expect(hint).toContain('add_object の形');
    expect(hint).toContain('"props"');
  });

  it('text に parameterIds を指定したら、calculator で紐付ける方法を返す', () => {
    const hint = designOperationRejectionHint(
      {
        code: 'forbidden_property',
        message: 'text では parameterIds を指定できません',
      },
      { kind: 'add_object' },
    );
    expect(hint).toContain('"variableId"');
    expect(hint).toContain(
      'parameterIds は open_design_editor が返す読み取り専用',
    );
  });

  // PRJ-3-3525: QR と背景画像への紐付けが拒否され、直し方が返らなかった。文言は core 0.2.162 の実際の出力
  it.each([
    ['qr', 'calculator', 'qr の qrText に'],
    ['qr', 'srcParamKey', 'qr の qrText に'],
    ['qr', 'parameterIds', 'qr の qrText に'],
    ['barcode', 'calculator', 'barcode の code に'],
    ['checkbox', 'calculator', 'checkbox の checkedParamId に'],
    ['image', 'calculator', 'image の srcParamKey に'],
    ['image', 'src', 'image の srcParamKey に'],
  ])(
    '%s に %s を指定して拒否されたら、その種別の紐付け先だけを返す',
    (objectType, property, expected) => {
      const hint = designOperationRejectionHint(
        {
          code: 'forbidden_property',
          message: `${objectType} では ${property} を指定できません`,
        },
        { kind: 'update_object', pageId: 'p', objectId: 'o', patch: {} },
      );
      expect(hint).toContain(expected);
      // text 用の書き方を返すと、同じ拒否を繰り返させる
      expect(hint).not.toContain('literalVariable');
    },
  );

  it.each(['srcParamKey', 'calculator', 'label2, imageParamKey'])(
    'ページの背景に %s を指定して拒否されたら、全面の画像で代える方法を返す',
    (fields) => {
      const hint = designOperationRejectionHint(
        {
          code: 'forbidden_property',
          message: `ページで変更できないフィールドです: ${fields}`,
        },
        { kind: 'update_page', pageId: 'p', patch: {} },
      );
      expect(hint).toContain('ページの背景');
      expect(hint).toContain('srcParamKey');
      expect(hint).toContain('toIndex: 0');
    },
  );

  it.each([
    'qr では oldPosition を指定できません',
    'image では draggable を指定できません',
    'ページで変更できないフィールドです: objectSchemes',
    'constructor では calculator を指定できません',
  ])('紐付けと関係ない拒否（%s）には紐付け方を添えない', (message) => {
    expect(
      designOperationRejectionHint(
        { code: 'forbidden_property', message },
        { kind: 'update_object' },
      ),
    ).toBe('');
  });

  it('ツールの説明に、文字以外の紐付け先とページの背景の代え方を載せる', () => {
    for (const field of [
      'qr は qrText',
      'barcode は code',
      'checkbox は checkedParamId',
      'image は srcParamKey',
      '表の列は columns の各列の calculator',
    ])
      expect(DESIGN_OPERATION_QUICK_REFERENCE).toContain(field);
    expect(DESIGN_OPERATION_QUICK_REFERENCE).toContain(
      'ページの背景（update_page の image）にはパラメータを紐付けられません',
    );
  });

  it.each(['toString', 'constructor', '__proto__', 'hasOwnProperty'])(
    'Object.prototype のキー（%s）を kind に書いても、それを正しい kind として案内しない',
    (kind) => {
      const unknown = designOperationRejectionHint(
        { code: 'unknown_kind', message: `未知の操作 kind です: ${kind}` },
        { kind },
      );
      expect(unknown).not.toContain('この操作は');
      expect(unknown).not.toContain('native code');
      expect(
        designOperationRejectionHint(
          { code: 'invalid_field', message: 'x' },
          { kind },
        ),
      ).toBe('');
    },
  );

  it('core が理由つきで断った既知の操作（outcome: unsupported）には添えない', () => {
    expect(
      designOperationRejectionHint(
        { code: 'unknown_kind', message: 'この操作はまだ使えません' },
        { kind: 'add_object' },
        'unsupported',
      ),
    ).toBe('');
  });

  it('文言ではなく code と操作の kind で判定する（invalid_field は文言が変わっても形を返す）', () => {
    const hint = designOperationRejectionHint(
      { code: 'invalid_field', message: 'unexpected field: object' },
      { kind: 'add_object', object: {} },
    );
    expect(hint).toContain('add_object の形');
  });

  it('直し方が決まらない拒否には空文字を返す', () => {
    expect(
      designOperationRejectionHint(
        { code: 'not_found', message: 'o9 がありません' },
        { kind: 'update_object' },
      ),
    ).toBe('');
    expect(designOperationRejectionHint({}, undefined)).toBe('');
  });
});

describe('preview_design_changes の説明', () => {
  it('操作の書き方（kind・主な形・パラメータの紐付け）をツールの説明に載せる', () => {
    expect(previewDesignChangesTool.description).toContain(
      DESIGN_OPERATION_QUICK_REFERENCE,
    );
    expect(DESIGN_OPERATION_QUICK_REFERENCE).toContain(
      '"kind": "update_object"',
    );
    expect(DESIGN_OPERATION_QUICK_REFERENCE).toContain('"type" ではない');
    expect(DESIGN_OPERATION_QUICK_REFERENCE).toContain('literalVariable');
  });

  // core（report-flow-core app/src/agent-ops/validate.ts の OPERATION_FIELDS）と同じ一覧
  it('kind の一覧は core の OPERATION_FIELDS と同じ 16 種', () => {
    expect([...DESIGN_OPERATION_KINDS].sort()).toEqual(
      [
        'add_page',
        'duplicate_page',
        'update_page',
        'delete_page',
        'set_fixed_region',
        'move_page',
        'add_object',
        'update_object',
        'delete_object',
        'reorder_object',
        'group_objects',
        'ungroup_object',
        'move_object',
        'add_parameter',
        'update_parameter',
        'delete_parameter',
      ].sort(),
    );
  });
});
