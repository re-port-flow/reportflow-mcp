import { SAMPLE_GENERATION_POLICY } from './sample-policy';
import { getDesignParametersTool } from './get-design-parameters';
import { generatePdfSyncTool } from './generate-pdf-sync';
import { generatePdfAsyncTool } from './generate-pdf-async';
import { SERVER_INSTRUCTIONS } from '../instructions';

// PRJ-3-2280: ツール説明の「架空値の生成は禁止」と、接続時の案内 (instructions) の
// 「明示ラベル付きのサンプルを先に 1 枚作ってよい」が逆向きだったのを、1 文にそろえた。
describe('試用時のサンプル生成の方針（PRJ-3-2280）', () => {
  // generate_pdf_async は PRJ-3-2717 で追加 (「まずユーザーに値を尋ねる」が残っていた)
  const tools = [
    getDesignParametersTool,
    generatePdfSyncTool,
    generatePdfAsyncTool,
  ];

  it.each(tools)('$name の説明に方針の文がそのまま入る', (tool) => {
    expect(tool.description).toContain(SAMPLE_GENERATION_POLICY);
  });

  it.each(tools)(
    '$name の説明に、サンプルを一律に禁じる旧文言が残っていない',
    (tool) => {
      expect(tool.description).not.toContain('架空値の生成は禁止');
      expect(tool.description).not.toContain('架空の値を勝手に生成しないこと');
      expect(tool.description).not.toContain('まずユーザーに値を尋ねること');
    },
  );

  it('実データを推測で埋めて本物に見せない方針は維持する', () => {
    expect(SAMPLE_GENERATION_POLICY).toContain(
      '実データを推測で埋めて本物のように見せないこと',
    );
  });

  // 仕様変更 (PRJ-3-2717): #216 の「聞き返さずにサンプルを作る」を撤回 (kobori 判断)。
  // 利用者が実データを持っていると出力ページの無駄と作り直しになる。足りない値は聞き、
  // 同じ返答でサンプルという選択肢を添えて聞き返しを 1 回にまとめる。
  it('足りない値があれば生成せずに聞き、サンプルは利用者が選んだときだけ作る', () => {
    expect(SAMPLE_GENERATION_POLICY).toContain(
      '必要な値が足りないときは、生成せずにユーザーに尋ねること',
    );
    expect(SAMPLE_GENERATION_POLICY).toContain(
      'ユーザーが選んだときに限り生成し',
    );
    expect(SAMPLE_GENERATION_POLICY).not.toContain('聞き返さずに');
  });

  it('尋ねる返答の中で、足りない項目とサンプルという選択肢を示して 1 回にまとめる', () => {
    expect(SAMPLE_GENERATION_POLICY).toContain(
      '同じ返答の中で、足りない項目を示し',
    );
    expect(SAMPLE_GENERATION_POLICY).toContain('選択肢として添え');
    expect(SAMPLE_GENERATION_POLICY).toContain('聞き返しを 1 回にまとめること');
  });

  it('サンプルは PDF 1 件だけ。サンプルとページ消費を明記し、実データで作り直すと伝える', () => {
    expect(SAMPLE_GENERATION_POLICY).toContain('PDF を 1 件だけ');
    // ページ数の保証ではない。消費したこと・複数ページになりうることを利用者に伝える (PR #216 の指摘)
    expect(SAMPLE_GENERATION_POLICY).toContain('出力ページを消費したこと');
    expect(SAMPLE_GENERATION_POLICY).toContain('複数ページになり');
    expect(SAMPLE_GENERATION_POLICY).toContain('サンプルであること、');
    expect(SAMPLE_GENERATION_POLICY).toContain('を明記');
    expect(SAMPLE_GENERATION_POLICY).toContain(
      '実データで作り直すと伝えること。',
    );
  });

  it('instructions 側も同じ方針（聞く・同じ返答でサンプルを選択肢に・選んだときだけ作る）', () => {
    expect(SERVER_INSTRUCTIONS).toContain(
      'When required values are missing, do not generate yet — ask for them.',
    );
    expect(SERVER_INSTRUCTIONS).toContain(
      'offer, as an alternative, one clearly-labelled sample PDF',
    );
    expect(SERVER_INSTRUCTIONS).toContain(
      'so the user only has to answer once',
    );
    expect(SERVER_INSTRUCTIONS).toContain(
      'Generate a sample only if the user chooses it',
    );
    expect(SERVER_INSTRUCTIONS).toContain(
      'it used output pages (a multi-page template uses several)',
    );
    expect(SERVER_INSTRUCTIONS).toContain('offer to redo it with real data');
    // #216 の文言が残っていないこと
    expect(SERVER_INSTRUCTIONS).not.toContain('do not stop to ask for them');
  });

  it('ツール名は変わらない', () => {
    expect(getDesignParametersTool.name).toBe('get_design_parameters');
    expect(generatePdfSyncTool.name).toBe('generate_pdf_sync');
  });
});
