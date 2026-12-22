/**
 * 変更案（操作の batch）の書き方を、ツールの説明と拒否のエラー文に載せる（PRJ-3-3211）。
 *
 * 書き方は batch 引数の説明（`designBatchInputSchema`）に長く書いてあるが、ChatGPT
 * （2026-12-08 本番の会話）は `type` / `updateObject` / `remove_object` / add_object の
 * `object` / `bind_parameter` と推測で 7 回外し、パラメータの紐付けを諦めた。拒否の
 * エラー文が「未知の操作 kind です: undefined」だけで、正しい書き方を示していなかった。
 * そこで、ホストが必ずモデルへ渡すツールの説明に短い一覧を置き、拒否されたときは
 * その場で正しい形を返す。
 *
 * kind と各操作のフィールドは report-flow-core の `OPERATION_FIELDS`
 * （app/src/agent-ops/validate.ts）と同じにする。この MCP は core に依存しないので手で
 * 合わせている。core に kind を足したらここにも足す。
 */

import { isDesignImageImportEnabled } from '../chatgpt-file.js';

/** kind ごとの書き方（core の OPERATION_FIELDS と同じフィールドだけを使う） */
export const DESIGN_OPERATION_SHAPES: Readonly<Record<string, string>> = {
  update_object:
    '{ "kind": "update_object", "pageId": "<ページID>", "objectId": "<オブジェクトID>", "patch": { "x": 70, "y": 159, "text": "新しい文言" } }',
  add_object:
    '{ "kind": "add_object", "pageId": "<ページID>", "objectType": "text", "ref": "$name", "props": { "x": 76, "y": 322, "width": 200, "height": 14, "fontSize": 9, "text": "" } }（objectType は text / image / qr / barcode / rectangle / ellipse / table / chart / checkbox / map）',
  delete_object:
    '{ "kind": "delete_object", "pageId": "<ページID>", "objectId": "<オブジェクトID>" }',
  reorder_object:
    '{ "kind": "reorder_object", "pageId": "<ページID>", "objectId": "<オブジェクトID>", "toIndex": 0 }',
  group_objects:
    '{ "kind": "group_objects", "pageId": "<ページID>", "objectIds": ["<ID>", "<ID>"], "ref": "$group", "props": { "label": "集計欄" } }',
  ungroup_object:
    '{ "kind": "ungroup_object", "pageId": "<ページID>", "objectId": "<グループID>" }',
  move_object:
    '{ "kind": "move_object", "pageId": "<ページID>", "objectId": "<オブジェクトID>", "groupId": "<移し先グループID。ページ直下は null>" }',
  add_page:
    '{ "kind": "add_page", "afterPageId": "<ページID。末尾は null>", "ref": "$page" }',
  duplicate_page:
    '{ "kind": "duplicate_page", "pageId": "<ページID>", "ref": "$copy" }',
  update_page:
    '{ "kind": "update_page", "pageId": "<ページID>", "patch": { "image": "<背景画像の画像キー（ファイル名は不可）。外すときは null>" } }',
  delete_page: '{ "kind": "delete_page", "pageId": "<ページID>" }',
  move_page:
    '{ "kind": "move_page", "pageId": "<ページID>", "afterPageId": "<ページID。先頭は null>" }',
  set_fixed_region:
    '{ "kind": "set_fixed_region", "region": "header", "enabled": true, "height": 100 }',
  add_parameter:
    '{ "kind": "add_parameter", "ref": "$tel", "parameter": { "key": "tel", "type": "string", "label": "電話番号", "value": "03-0000-0000" } }',
  update_parameter:
    '{ "kind": "update_parameter", "parameterId": "<パラメータID>", "patch": { "label": "新しいラベル" } }',
  delete_parameter:
    '{ "kind": "delete_parameter", "parameterId": "<パラメータID>" }',
};

export const DESIGN_OPERATION_KINDS = Object.keys(DESIGN_OPERATION_SHAPES);

/** よく推測される別名 → 正しい kind */
const KIND_ALIASES: Readonly<Record<string, string>> = {
  remove_object: 'delete_object',
  removeobject: 'delete_object',
  deleteobject: 'delete_object',
  updateobject: 'update_object',
  addobject: 'add_object',
  create_object: 'add_object',
  remove_page: 'delete_page',
  remove_parameter: 'delete_parameter',
  bind_parameter: 'update_object',
  bindparameter: 'update_object',
};

/** パラメータの値を文字に出す方法（text は parameterIds を持てない） */
export const PARAMETER_BINDING_HINT =
  'パラメータの値を帳票に出すには、text の calculator を { "isVariable": true, "ast": { "type": "literalVariable", "variableId": "<パラメータの id か同じ batch の ref>" } } にします（既存の text なら update_object の patch、新しく置くなら add_object の props に入れる）。parameterIds は open_design_editor が返す読み取り専用の情報で、指定できません。ラベル（固定文字）と値は別の text にします。';

/**
 * 文字以外へのパラメータの紐付け方（PRJ-3-3525）。
 *
 * ChatGPT（2026-12-20 本番）は QR と背景画像への紐付けを forbidden_property で拒否され、諦めた。
 * 欄の名前は batch 引数の説明にはあったが、ツールの説明と拒否のエラー文は text の calculator
 * だけを案内し、ほかの種別では calculator を指定できないことを書いていなかった。欄の名前は core の `PARAMETER_ID_FIELDS`
 * （app/src/agent-ops/apply.ts）と同じにする。
 */
const OBJECT_BINDING_HINTS: Readonly<Record<string, string>> = {
  text: PARAMETER_BINDING_HINT,
  qr: 'QR コードにパラメータの値を入れるには、qr の qrText にパラメータの id（同じ batch で作ったものは ref）を文字列のまま入れます（例: "patch": { "qrText": "<パラメータの id>" }）。qr に calculator・srcParamKey・parameterIds は指定できません。',
  barcode:
    'バーコードにパラメータの値を入れるには、barcode の code にパラメータの id（同じ batch で作ったものは ref）を文字列のまま入れます。barcode に calculator・parameterIds は指定できません。',
  checkbox:
    'チェックの有無をパラメータで決めるには、checkbox の checkedParamId に boolean 型パラメータの id（同じ batch で作ったものは ref）を入れます。checkbox に calculator・parameterIds は指定できません。',
  image:
    '画像をパラメータで差し替えるには、image の srcParamKey に url 型パラメータの id（同じ batch で作ったものは ref）を入れます（例: "patch": { "srcParamKey": "<パラメータの id>" }。imgId は不要）。image に calculator・src・parameterIds は指定できません。',
};

/** ページの背景（update_page の image）はパラメータを指せないので、全面の画像で代える */
export const PAGE_BACKGROUND_BINDING_HINT =
  'ページの背景（update_page の image）にはパラメータを紐付けられません。背景をパラメータで差し替えるには、ページと同じ大きさの image を add_object で置き（props は name・x: 0・y: 0・width・height と、url 型パラメータの id か ref を入れた srcParamKey）、reorder_object の toIndex: 0 で最背面にします。元の背景が要らなければ update_page の image を null にして外します。';

/** 拒否されたプロパティが、パラメータの紐付けを狙ったものか（色や線などの拒否には案内を付けない） */
const BINDING_PROPERTY =
  /param|variable|calculator|formula|expression|bind|^(src|url|text|value|content|data|qrText|code)$/i;

/**
 * forbidden_property の拒否に返す紐付け方（当てはまらなければ undefined）。
 *
 * update_object の操作には種別が入っていないので、種別とプロパティ名は core の文言
 * （「qr では calculator を指定できません」「ページで変更できないフィールドです: a, b」）から読む。
 */
const bindingHintFor = (message: string): string | undefined => {
  const page = /^ページで変更できないフィールドです: (.+)$/.exec(message);
  if (page) {
    return page[1].split(', ').some((name) => BINDING_PROPERTY.test(name))
      ? PAGE_BACKGROUND_BINDING_HINT
      : undefined;
  }
  const object = /^(\w+) では (\S+) を指定できません$/.exec(message);
  if (object && BINDING_PROPERTY.test(object[2])) {
    const hint = lookup(OBJECT_BINDING_HINTS, object[1]);
    if (hint !== undefined) return hint;
  }
  return /parameterIds/.test(message) ? PARAMETER_BINDING_HINT : undefined;
};

/** 用紙の大きさの変え方（操作の kind ではなく、引数 pageSize で渡す。PRJ-3-3379） */
export const PAGE_SIZE_HINT =
  '用紙の大きさ・縦横の向きは batch の操作では変えられず、preview_design_changes の引数 pageSize（{ "widthMm": 297, "heightMm": 210 } のように mm。全ページに効く）で変えます。用紙だけを変えるときは batch を省略します。';

/**
 * 背景画像・画像オブジェクトに入れられるキーの説明（PRJ-3-3397）。
 *
 * ChatGPT（2026-12-15 staging）は、会話に添付した画像のファイル名「RL293-01.png」を update_page の
 * image に入れて asset_not_allowed で拒否された。この説明を足す前で、register_design_image は一度も
 * 呼ばれていない（足した後の会話では 10 枚の登録・プレビュー・適用まで通った）。
 * 一覧には「画像キー」とだけあり、どこで得るかが書かれていなかった。
 * register_design_image を出さない環境では、そのツールを案内しない。
 */
export const imageKeyHint = (
  imageImportEnabled: boolean = isDesignImageImportEnabled(),
): string =>
  imageImportEnabled
    ? 'ページの背景（update_page の image）と画像オブジェクトの imgId に入れるのは画像キーで、ファイル名は使えません。会話に添付された画像を使うときは、先に register_design_image で登録し、返った imageKey（結果の operation）を batch に入れます。'
    : 'ページの背景（update_page の image）と画像オブジェクトの imgId に入れるのは、テンプレートに既にある画像の画像キーだけで、ファイル名は使えません。会話に添付された画像はここからは登録できないので、open_design_editor の editorUrl からエディタで設定するようユーザーに案内してください。';

/** ツールの説明に載せる短い一覧 */
export const DESIGN_OPERATION_QUICK_REFERENCE =
  '書き方: batch は { "schemaVersion": 2, "operations": [...] }。各操作は "kind" で種類を指定する（"type" ではない）。kind は ' +
  DESIGN_OPERATION_KINDS.join(' / ') +
  ' のどれか（snake_case）。主な形: ' +
  ['update_object', 'add_object', 'delete_object']
    .map((kind) => DESIGN_OPERATION_SHAPES[kind])
    .join(' ／ ') +
  '。ページの背景画像は ' +
  DESIGN_OPERATION_SHAPES['update_page'] +
  '（重ねて置く画像オブジェクトは add_object の image で、別のもの）。' +
  imageKeyHint() +
  PAGE_SIZE_HINT +
  PARAMETER_BINDING_HINT +
  'qr・barcode・checkbox・image は calculator ではなく、パラメータの id か ref を次の欄に入れます（表の列は columns の各列の calculator のまま）: qr は qrText、barcode は code、checkbox は checkedParamId（boolean 型）、image は srcParamKey（url 型）。' +
  PAGE_BACKGROUND_BINDING_HINT;

type RejectedError = { code?: unknown; message?: unknown };

const normalizeKind = (value: string): string =>
  value
    .trim()
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .toLowerCase();

/**
 * 信頼できない文字列で表を引く。`toString` や `constructor` などの Object.prototype の
 * キーに当たらないよう、自前のプロパティだけを見る（セルフレビュー F1）
 */
const lookup = (
  table: Readonly<Record<string, string>>,
  key: string,
): string | undefined =>
  Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;

/** 推測された kind の綴りから、正しい kind を探す（見つからなければ undefined） */
const guessKind = (raw: string): string | undefined => {
  const normalized = normalizeKind(raw);
  if (lookup(DESIGN_OPERATION_SHAPES, normalized) !== undefined)
    return normalized;
  return (
    lookup(KIND_ALIASES, normalized) ??
    lookup(KIND_ALIASES, normalized.replace(/_/g, ''))
  );
};

/** 操作が用紙の大きさを変えようとしたものか（kind かページの patch のキーから） */
const mentionsPageSize = (op: Record<string, unknown> | undefined): boolean => {
  if (op === undefined) return false;
  const raw = op.kind ?? op.type ?? op.op ?? op.action;
  if (typeof raw !== 'string') return false;
  const kind = normalizeKind(raw);
  if (/page_?size|paper/.test(kind)) return true;
  const { patch } = op;
  return (
    kind === 'update_page' &&
    patch !== null &&
    typeof patch === 'object' &&
    Object.keys(patch).some((key) =>
      /^(width|height|isHorizontal|orientation)|size/i.test(key),
    )
  );
};

/**
 * 拒否されたときの直し方（該当しなければ空文字）。
 *
 * 判定は core の拒否の code・outcome と、拒否された操作そのもので行い、エラー文の文言には
 * 頼らない（core の文言が変わると黙って付かなくなるため。セルフレビュー F2）。例外は
 * forbidden_property で、どの種別のどのプロパティかを文言から読む（{@link bindingHintFor}）。
 * - unknown_kind（outcome が unsupported 以外）: 使える kind の一覧と、推測できれば正しい形
 *   （outcome が unsupported の unknown_kind は、core が理由つきで断った既知の操作なので添えない）
 * - invalid_field: 拒否された操作の kind の形
 * - asset_not_allowed: 画像キーの得かた（{@link imageKeyHint}。ファイル名を入れて拒否された）
 */
export const designOperationRejectionHint = (
  error: RejectedError,
  operation: unknown,
  outcome?: unknown,
  imageImportEnabled: boolean = isDesignImageImportEnabled(),
): string => {
  const code = typeof error.code === 'string' ? error.code : '';
  const message = typeof error.message === 'string' ? error.message : '';
  const op =
    operation !== null &&
    typeof operation === 'object' &&
    !Array.isArray(operation)
      ? (operation as Record<string, unknown>)
      : undefined;
  const hints: string[] = [];

  if (code === 'unknown_kind' && outcome !== 'unsupported') {
    const raw = op?.kind ?? op?.type ?? op?.op ?? op?.action;
    let guessed = typeof raw === 'string' ? guessKind(raw) : undefined;
    // 名前からは update_object と読めても、オブジェクトを指さずパラメータだけを指す操作は
    // パラメータそのものを変えたい（update_parameter）。フィールドで分ける（PR #249 のレビュー）
    if (
      guessed === 'update_object' &&
      op?.objectId === undefined &&
      op?.parameterId !== undefined
    ) {
      guessed = 'update_parameter';
    }
    if (op !== undefined && op.kind === undefined && op.type !== undefined) {
      hints.push('操作の種類は "type" ではなく "kind" に書きます。');
    }
    hints.push(`使える kind: ${DESIGN_OPERATION_KINDS.join(' / ')}。`);
    if (guessed !== undefined) {
      hints.push(
        `この操作は ${guessed} です: ${DESIGN_OPERATION_SHAPES[guessed]}`,
      );
    }
    if (
      guessed === 'update_object' &&
      typeof raw === 'string' &&
      /param/i.test(raw)
    ) {
      hints.push(PARAMETER_BINDING_HINT);
    }
  }

  if (code === 'invalid_field' && typeof op?.kind === 'string') {
    const shape = lookup(DESIGN_OPERATION_SHAPES, op.kind);
    if (shape !== undefined) hints.push(`${op.kind} の形: ${shape}`);
  }

  if (
    code === 'invalid_page_size' ||
    // 用紙の大きさを操作や update_page のフィールドで変えようとした
    (hints.length > 0 && mentionsPageSize(op))
  ) {
    hints.push(PAGE_SIZE_HINT);
  }

  if (code === 'image_asset_expired') {
    hints.push(
      '登録した画像は適用しないまま時間が経つと消えます。register_design_image で同じ画像を登録し直し、返った imageKey で変更案を作り直してください。',
    );
  }

  if (code === 'asset_not_allowed') {
    hints.push(imageKeyHint(imageImportEnabled));
  }

  if (code === 'forbidden_property') {
    const hint = bindingHintFor(message);
    if (hint !== undefined) hints.push(hint);
  }

  return hints.join(' ');
};
