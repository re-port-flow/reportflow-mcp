import { versionedWidgetUri } from './widget-uri';
import { DESIGN_EDITOR_WIDGET_URI } from './design-editor';
import { TEMPLATE_LIST_WIDGET_URI } from './template-list';
import { PDF_DOWNLOAD_PROBE_WIDGET_URI } from './pdf-download-probe';
import { PDF_SAVE_WIDGET_URI } from './pdf-save';
import { PUBLISHED_WIDGET_URIS } from './widget-versions';

describe('versionedWidgetUri', () => {
  it('同じ中身なら同じ URI（直していない widget は ChatGPT のキャッシュをそのまま使える）', () => {
    expect(versionedWidgetUri('x', '<div>a</div>')).toBe(
      versionedWidgetUri('x', '<div>a</div>'),
    );
  });

  it('中身が 1 文字でも違えば URI が変わる（直した widget が ChatGPT に届く）', () => {
    expect(versionedWidgetUri('x', '<div>a</div>')).not.toBe(
      versionedWidgetUri('x', '<div>b</div>'),
    );
  });

  it('ui://widget/<名前>-<ハッシュ 12 桁>.html の形', () => {
    expect(versionedWidgetUri('design-editor', 'html')).toMatch(
      /^ui:\/\/widget\/design-editor-[0-9a-f]{12}\.html$/,
    );
  });

  it('公開している widget はどれもハッシュ付きの URI で、互いに重ならない', () => {
    const uris = [
      DESIGN_EDITOR_WIDGET_URI,
      TEMPLATE_LIST_WIDGET_URI,
      PDF_DOWNLOAD_PROBE_WIDGET_URI,
      PDF_SAVE_WIDGET_URI,
    ];
    for (const uri of uris) {
      expect(uri).toMatch(/^ui:\/\/widget\/[a-z-]+-[0-9a-f]{12}\.html$/);
    }
    expect(new Set(uris).size).toBe(uris.length);
  });

  // 古い URI は `ui://widget/<名前>{suffix}` で照合するので、名前が別の widget の接頭辞だと
  // 相手の古い URI を横取りする（pdf-download が pdf-download-probe に当たった。PRJ-3-3210）
  it('widget の名前はどれも、ほかの widget の名前の接頭辞になっていない', () => {
    const names = Object.keys(PUBLISHED_WIDGET_URIS);
    for (const a of names) {
      for (const b of names) {
        if (a !== b) expect(b.startsWith(a)).toBe(false);
      }
    }
  });

  // widget の HTML を変えたら、この一覧に新しい URI を足す（古い版のサーバーが新しい URI に
  // 古い HTML を返さないよう、受ける古い URI は一覧に載ったものだけにしている）
  it.each([
    ['design-editor', DESIGN_EDITOR_WIDGET_URI],
    ['template-list', TEMPLATE_LIST_WIDGET_URI],
    ['pdf-download-probe', PDF_DOWNLOAD_PROBE_WIDGET_URI],
    ['pdf-save', PDF_SAVE_WIDGET_URI],
  ] as const)(
    '今の %s の URI が widget-versions.ts の一覧に入っている',
    (name, uri) => {
      expect(PUBLISHED_WIDGET_URIS[name]).toContain(uri);
    },
  );
});
