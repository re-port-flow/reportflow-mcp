/**
 * 公開したことのある widget の URI（PRJ-3-3211）。古い URI を読みに来たときに今の HTML を
 * 返すのは、ここに載っている URI だけ。
 *
 * どんな URI でも受けると、ローリングデプロイ中に古い版のサーバーが**新しい版の** URI に
 * 古い HTML を返し、それが ChatGPT にその URI でキャッシュされて残る（reportflow-mcp#252 の
 * レビュー指摘）。知らない URI は「見つからない」にする。
 *
 * **widget の HTML を変えたら、新しい URI（テストが表示する）を末尾に足す。消さない。**
 * `widget-uri.spec.ts` が、今の URI がこの一覧に入っていることを確かめる。
 */
export const PUBLISHED_WIDGET_URIS = {
  'design-editor': [
    // ハッシュを入れる前の固定 URI（2026-12-08 まで）
    'ui://widget/design-editor.html',
    'ui://widget/design-editor-590477a3eecc.html',
    'ui://widget/design-editor-48438a503a94.html',
    'ui://widget/design-editor-319d4d1a5a31.html',
    'ui://widget/design-editor-a59ed02548e0.html',
    'ui://widget/design-editor-d6b5fc791c7a.html',
    'ui://widget/design-editor-ed4221053e15.html',
    'ui://widget/design-editor-edbbe323fa41.html',
    'ui://widget/design-editor-ee742543a676.html',
    'ui://widget/design-editor-782176a611e8.html',
    'ui://widget/design-editor-3a01ee31c43d.html',
  ],
  'template-list': [
    'ui://widget/template-list.html',
    'ui://widget/template-list-00ff2484d978.html',
  ],
  'pdf-save': ['ui://widget/pdf-save-f6f8f9ee40ef.html'],
  'pdf-download-probe': [
    'ui://widget/pdf-download-probe.html',
    'ui://widget/pdf-download-probe-9a1cfb3066f4.html',
    'ui://widget/pdf-download-probe-9b678eb96e29.html',
    'ui://widget/pdf-download-probe-95fa99ea7a3d.html',
    'ui://widget/pdf-download-probe-62e4eab7265b.html',
  ],
} as const satisfies Record<string, readonly string[]>;

export type WidgetName = keyof typeof PUBLISHED_WIDGET_URIS;
