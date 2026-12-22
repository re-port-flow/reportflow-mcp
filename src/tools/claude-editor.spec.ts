import { DESIGN_EDITOR_WIDGET_URI } from '../widgets/design-editor';
import { openDesignEditorTool } from './open-design-editor';
import { previewDesignChangesTool } from './preview-design-changes';
import {
  PREVIEW_IMAGE_SENTENCE_FOR_MODEL,
  claudeEditorDescription,
  claudeEditorToolMeta,
  measureClaudeEditorResult,
} from './claude-editor';
import type { DesignEditorToolResult } from './design-editor-common';

describe('Claude の検証プロファイルの部品 (PRJ-3-3452)', () => {
  it('ツールの _meta は標準のネストした ui.resourceUri と旧来の平らなキーだけ', () => {
    expect(claudeEditorToolMeta()).toEqual({
      ui: { resourceUri: DESIGN_EDITOR_WIDGET_URI },
      'ui/resourceUri': DESIGN_EDITOR_WIDGET_URI,
    });
  });

  it('開くツールの説明は Claude の編集画面として案内する（ChatGPT 経路の定義は変えない）', () => {
    expect(openDesignEditorTool.description).toContain('ChatGPT 内の');
    const forClaude = claudeEditorDescription(openDesignEditorTool.description);
    expect(forClaude).toContain('Claude 内の編集画面');
    expect(forClaude).not.toContain('ChatGPT');
  });

  // Claude 向けの接続はプレビュー画像をモデルに付けない（PRJ-3-3452）。説明が「画像で確かめて」の
  // ままだと、モデルは届かない画像を前提に動く
  it('プレビューの説明は、画像をユーザーに画面で確かめてもらう文にする（ChatGPT 経路の定義は変えない）', () => {
    // 置き換え元の文がそのまま含まれている（文言が変わって置き換えが黙って外れないように）
    expect(previewDesignChangesTool.description).toContain(
      PREVIEW_IMAGE_SENTENCE_FOR_MODEL,
    );
    const forClaude = claudeEditorDescription(
      previewDesignChangesTool.description,
    );
    expect(forClaude).not.toContain(PREVIEW_IMAGE_SENTENCE_FOR_MODEL);
    expect(forClaude).toContain('この接続では画像はモデルに渡りません');
    expect(forClaude).toContain('ユーザーに画面で確かめてもらって');
  });

  it('結果の大きさは content の画像と _meta のプレビューを別に数え、中身は返さない', () => {
    const result = {
      content: [
        { type: 'text', text: '秘密の帳票本文' },
        { type: 'image', data: 'A'.repeat(100), mimeType: 'image/png' },
        { type: 'image', data: 'B'.repeat(50), mimeType: 'image/png' },
      ],
      structuredContent: { view: 'current', designId: 'd1' },
      _meta: {
        'reportflow/preview': {
          pages: [
            { page: 1, pngBase64: 'A' },
            { page: 2, pngBase64: 'B' },
          ],
        },
      },
    } as unknown as DesignEditorToolResult;
    const size = measureClaudeEditorResult('open_design_editor', result);
    expect(size).toEqual({
      tool: 'open_design_editor',
      isError: false,
      totalChars: JSON.stringify(result).length,
      contentImages: 2,
      contentImageChars: 150,
      metaPreviewPages: 2,
    });
    expect(JSON.stringify(size)).not.toContain('秘密の帳票本文');
  });

  it('プレビューが無い失敗の結果も数えられる', () => {
    const size = measureClaudeEditorResult('preview_design_changes', {
      content: [{ type: 'text', text: 'x' }],
      isError: true,
    });
    expect(size).toMatchObject({
      isError: true,
      contentImages: 0,
      metaPreviewPages: 0,
    });
  });
});
