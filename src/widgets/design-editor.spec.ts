import { Script } from 'node:vm';
import {
  DESIGN_EDITOR_WIDGET_HTML,
  DESIGN_EDITOR_WIDGET_URI,
} from './design-editor';

/**
 * 編集 widget（PRJ-3-2679）の静的な性質。ブラウザでの動作（描画・callTool の順序）は
 * staging の ChatGPT 実機で確認する（Notion 仕様案 8）。ここでは「壊れた JS を出荷しない」
 * 「データを HTML として解釈させない」を固定する。
 */
const scriptOf = (html: string): string => {
  const match = /<script>([\s\S]*)<\/script>/.exec(html);
  if (!match) throw new Error('script が無い');
  return match[1];
};

describe('design-editor widget', () => {
  it('ui:// の URI で公開し、URI に中身のハッシュを入れる（ChatGPT のキャッシュを更新させる）', () => {
    expect(DESIGN_EDITOR_WIDGET_URI).toMatch(
      /^ui:\/\/widget\/design-editor-[0-9a-f]{12}\.html$/,
    );
  });

  it('埋め込みスクリプトが JavaScript として構文解析できる', () => {
    expect(() => new Script(scriptOf(DESIGN_EDITOR_WIDGET_HTML))).not.toThrow();
  });

  // ホストは window.openai を後から注入し openai:set_globals で知らせることがある。起動時に
  // 変数へ取ると空のまま固定され、編集画面が「読み込めませんでした」から戻らない
  // （PRJ-3-2679 のセルフレビューで Chromium 実行により検出）
  it('window.openai を起動時の変数に固定しない（毎回読み直す）', () => {
    const script = scriptOf(DESIGN_EDITOR_WIDGET_HTML);
    expect(script).not.toMatch(/var\s+\w+\s*=\s*window\.openai/);
    expect(script).toContain('function api()');
    expect(script).toContain("addEventListener('openai:set_globals'");
  });

  // set_globals は widgetState・displayMode などの変化でも来る。そのたびに toolOutput から
  // view を作り直すと、ウィジェットの callTool で作った変更案・結果不明時の executionId・
  // 入力途中の文言が消える（reportflow-mcp#208 のレビュー指摘。Chromium 実行で再現・修正確認）
  it('set_globals では、ホストの結果から作った view か、ホストの結果が変わったときだけ作り直す', () => {
    const script = scriptOf(DESIGN_EDITOR_WIDGET_HTML);
    // 仕様変更 (PRJ-3-2694): MCP Apps のツール結果 (ui/notifications/tool-result) でも同じ
    // 処理を通すため、set_globals の処理を名前付き関数 onHostChange にして両方に登録した
    const listener = /function onHostChange\(\) \{([\s\S]*?)\n {2}\}\n/.exec(
      script,
    );
    expect(listener?.[1]).toContain(
      'if (viewFromHost || key !== shownHostKey)',
    );
    expect(script).toContain(
      "addEventListener('openai:set_globals', onHostChange)",
    );
    expect(script).toContain('bridge.subscribe(onHostChange)');
    // ウィジェットが view を差し替える経路（プレビュー・読み直し・適用・破棄）は viewFromHost を下ろす
    // 仕様変更 (PRJ-3-3211): 中身が捨てられた結果の取り直し（recover）も view を差し替えるので 5 経路
    expect(script.match(/^ +viewFromHost = false;/gm)?.length).toBe(5);
    // 編集欄は再描画で作り直しても入力途中の文言を残す
    expect(script).toContain('drafts[draftKey] = input.value');
  });

  // ツールが返す view の種類ごとに表示の分岐があること。分岐が無いと current として描かれ、
  // 失敗が「空のテンプレート」に見える（reportflow-mcp#208 の指摘: rejected の分岐が無かった）
  it.each(['proposal', 'applied', 'discarded', 'rejected', 'error'])(
    'view=%s を表示する分岐がある',
    (kind) => {
      const script = scriptOf(DESIGN_EDITOR_WIDGET_HTML);
      expect(script).toContain(`view.kind === '${kind}'`);
    },
  );

  it('データを innerHTML / document.write で DOM に入れない（textContent と setAttribute だけ）', () => {
    const script = scriptOf(DESIGN_EDITOR_WIDGET_HTML);
    expect(script).not.toMatch(
      /innerHTML|outerHTML|insertAdjacentHTML|document\.write/,
    );
    expect(script).toContain('textContent');
  });

  it('外部リンクは http(s) のみ、画像は base64 の文字種を確かめてから data URI にする', () => {
    const script = scriptOf(DESIGN_EDITOR_WIDGET_HTML);
    expect(script).toContain('safeUrl');
    // 仕様変更 (PRJ-3-3211): サーバーは縮小した JPEG も返すので、形式は mimeType で選ぶ（png / jpeg のみ）
    expect(script).toContain(
      "'data:' + (p.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png') + ';base64,'",
    );
    expect(script).toContain('BASE64.test');
  });

  // 仕様変更 (PRJ-3-2694): ウィジェットでの編集をモデルが知らないと続きの改修ができないので、
  // 変えた内容の要約（文言は 200 字まで）を modelContent に置く。トークン・画像は置かない
  it('widgetState には識別子と、モデル向けの要約（modelContent）だけを置く（トークンを置かない）', () => {
    const script = scriptOf(DESIGN_EDITOR_WIDGET_HTML);
    const call = /api\(\)\.setWidgetState\(\{([\s\S]*?)\}\)/.exec(script);
    expect(call).not.toBeNull();
    const keys = (call?.[1] ?? '')
      .split('\n')
      .map((line) => /^\s*([A-Za-z]+):/.exec(line)?.[1])
      .filter(Boolean);
    // Apps SDK の構造化した widgetState: modelContent（モデル向け）と privateContent（識別子）
    expect(keys).toEqual([
      'modelContent',
      'privateContent',
      'designId',
      'revision',
      'lastAction',
      // 片付けた変更案の識別子（baseRevision と batch のハッシュ）と、適用・破棄のどちらか
      'settledProposal',
      'settledAction',
      // 仕様変更 (PRJ-3-3211): 中身が捨てられた変更案を最初に取り直したときの識別子と
      // baseRevision（iframe を作り直したときに、別の編集の後の取り直しで「適用」を出さない）
      'recoveredProposal',
      'recoveredBaseRevision',
      // 仕様変更 (PRJ-3-3379): 用紙の変更では revision が変わらないので、用紙の大きさも残す
      'recoveredBasePageSize',
    ]);
    expect(call?.[1]).not.toMatch(/proposalToken|pngBase64|executionId/);
  });

  // textarea の value は改行を \n にそろえて返す。元の文言もそろえて比べないと、\r を含む
  // 文言が触っていなくても update_object として送られる（reportflow-mcp#208 の指摘）
  it('変更の検出では元の文言の改行を \\n にそろえてから比べる', () => {
    const script = scriptOf(DESIGN_EDITOR_WIDGET_HTML);
    expect(script).toContain('original: normalizeNewlines(o.text)');
    expect(script).toContain('i.input.value !== i.original');
  });

  it('適用は apply_design_changes に baseRevision を expectedRevision として渡す', () => {
    const script = scriptOf(DESIGN_EDITOR_WIDGET_HTML);
    expect(script).toContain("call('apply_design_changes'");
    expect(script).toContain('expectedRevision: view.baseRevision');
  });
});
