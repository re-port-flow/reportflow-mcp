import {
  ResourceNotFoundError,
  ResourceTemplate,
} from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import {
  TEMPLATE_LIST_WIDGET_URI,
  TEMPLATE_LIST_WIDGET_HTML,
  WIDGET_MIME_TYPE,
} from '../widgets/template-list.js';
import {
  DESIGN_EDITOR_WIDGET_HTML,
  DESIGN_EDITOR_WIDGET_URI,
} from '../widgets/design-editor.js';
import {
  PDF_DOWNLOAD_PROBE_WIDGET_HTML,
  PDF_DOWNLOAD_PROBE_WIDGET_URI,
} from '../widgets/pdf-download-probe.js';
import {
  PDF_SAVE_WIDGET_HTML,
  PDF_SAVE_WIDGET_URI,
} from '../widgets/pdf-save.js';
import type { CapabilityToggle } from '../workspace-permission.js';
import {
  PUBLISHED_WIDGET_URIS,
  type WidgetName,
} from '../widgets/widget-versions.js';

type WidgetMeta = { title: string; description: string; mimeType: string };

/**
 * widget を登録する。今の URI（中身のハッシュ付き。widget-uri.ts）に加えて、公開したことの
 * ある古い URI（widget-versions.ts の一覧）にも今の HTML を返す（PRJ-3-3211）。デプロイ前に
 * 取ったツールの定義や、前に表示した会話の widget が古い URI を読みに来ても「見つからない」に
 * しないため。一覧に無い URI（自分より新しい版のハッシュを含む）は受けない。
 */
const registerWidget = (
  server: McpServer,
  resourceName: string,
  widget: WidgetName,
  uri: string,
  meta: WidgetMeta,
  html: string,
): CapabilityToggle => {
  const read = (target: URL) => ({
    contents: [{ uri: target.href, mimeType: WIDGET_MIME_TYPE, text: html }],
  });
  const published: readonly string[] = PUBLISHED_WIDGET_URIS[widget];
  const handles = [
    server.registerResource(resourceName, uri, meta, read),
    // 一覧（resources/list）には出さない。照合は `ui://widget/<名前>` で始まる URI 全部に
    // 当たるので、一覧に無い URI はここで「見つからない」にする
    server.registerResource(
      `${resourceName}-published`,
      new ResourceTemplate(`ui://widget/${widget}{suffix}`, {
        list: undefined,
      }),
      meta,
      (target: URL) => {
        if (!published.includes(target.href)) {
          throw new ResourceNotFoundError(target.href);
        }
        return read(target);
      },
    ),
  ];
  return {
    get enabled() {
      return handles[0].enabled;
    },
    enable: () => handles.forEach((h) => h.enable()),
    disable: () => handles.forEach((h) => h.disable()),
  };
};

/**
 * PDF ダウンロード形式の検証用 widget（PRJ-3-3210）。staging の ChatGPT App 経路で、
 * pdf_download_probe の `_meta["openai/outputTemplate"]` から参照される。静的 HTML。
 */
export const registerPdfDownloadProbeWidgetResource = (
  server: McpServer,
): CapabilityToggle =>
  registerWidget(
    server,
    'pdf-download-probe-widget',
    'pdf-download-probe',
    PDF_DOWNLOAD_PROBE_WIDGET_URI,
    {
      title: 'Re:port Flow PDF ダウンロード検証 Widget',
      description:
        '固定のダミー PDF で、ChatGPT にファイルとして保存させる手段を試す staging 専用の widget。',
      mimeType: WIDGET_MIME_TYPE,
    },
    PDF_DOWNLOAD_PROBE_WIDGET_HTML,
  );

/**
 * generate_pdf_sync の結果の widget（PRJ-3-3210）。HTTP の ChatGPT App 経路専用で、
 * generate_pdf_sync の `_meta["openai/outputTemplate"]` から参照される。静的 HTML で、
 * PDF はツール結果の `_meta` からだけ受け取る。
 */
export const registerPdfSaveWidgetResource = (
  server: McpServer,
): CapabilityToggle =>
  registerWidget(
    server,
    'pdf-save-widget',
    'pdf-save',
    PDF_SAVE_WIDGET_URI,
    {
      title: 'Re:port Flow PDF 保存 Widget',
      description:
        '出力した PDF を ChatGPT 上で保存する（できないときは出力履歴を開く）Apps SDK widget。',
      mimeType: WIDGET_MIME_TYPE,
    },
    PDF_SAVE_WIDGET_HTML,
  );

/**
 * テンプレートの編集画面 widget（PRJ-3-2679）を登録する。template-list と同じく
 * HTTP の ChatGPT App 経路専用で、open_design_editor / create_blank_design /
 * preview_design_changes の `_meta["openai/outputTemplate"]` から参照される。
 * 中身は静的 HTML（ワークスペースのデータを含まない）なので capability は public。
 */
export const registerDesignEditorWidgetResource = (
  server: McpServer,
): CapabilityToggle =>
  registerWidget(
    server,
    'design-editor-widget',
    'design-editor',
    DESIGN_EDITOR_WIDGET_URI,
    {
      title: 'Re:port Flow テンプレート編集 Widget',
      description:
        'テンプレートのプレビューと文言の編集、変更案の確認・適用を ChatGPT 上で行う Apps SDK widget。',
      mimeType: WIDGET_MIME_TYPE,
    },
    DESIGN_EDITOR_WIDGET_HTML,
  );

/**
 * ChatGPT Apps SDK 用の widget リソースを登録する。HTTP モード (ChatGPT 経路)
 * 専用。`ui://` URI / mimeType `text/html;profile=mcp-app` で公開し、対応する
 * ツールの `_meta["openai/outputTemplate"]` から参照される。
 */
export const registerWidgetResources = (
  server: McpServer,
): CapabilityToggle => {
  return registerWidget(
    server,
    'template-list-widget',
    'template-list',
    TEMPLATE_LIST_WIDGET_URI,
    {
      title: 'Re:port Flow テンプレート一覧 Widget',
      description:
        'search ツールの結果（テンプレート一覧）を ChatGPT 上でカード表示する Apps SDK widget。',
      mimeType: WIDGET_MIME_TYPE,
    },
    TEMPLATE_LIST_WIDGET_HTML,
  );
};
