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
import type { CapabilityToggle } from '../workspace-permission.js';

/**
 * テンプレートの編集画面 widget（PRJ-3-2679）を登録する。template-list と同じく
 * HTTP の ChatGPT App 経路専用で、open_design_editor / create_blank_design /
 * preview_design_changes の `_meta["openai/outputTemplate"]` から参照される。
 * 中身は静的 HTML（ワークスペースのデータを含まない）なので capability は public。
 */
export const registerDesignEditorWidgetResource = (
  server: McpServer,
): CapabilityToggle =>
  server.registerResource(
    'design-editor-widget',
    DESIGN_EDITOR_WIDGET_URI,
    {
      title: 'Re:port Flow テンプレート編集 Widget',
      description:
        'テンプレートのプレビューと文言の編集、変更案の確認・適用を ChatGPT 上で行う Apps SDK widget。',
      mimeType: WIDGET_MIME_TYPE,
    },
    (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: WIDGET_MIME_TYPE,
          text: DESIGN_EDITOR_WIDGET_HTML,
        },
      ],
    }),
  );

/**
 * ChatGPT Apps SDK 用の widget リソースを登録する。HTTP モード (ChatGPT 経路)
 * 専用。`ui://` URI / mimeType `text/html;profile=mcp-app` で公開し、対応する
 * ツールの `_meta["openai/outputTemplate"]` から参照される。
 */
export const registerWidgetResources = (
  server: McpServer,
): CapabilityToggle => {
  return server.registerResource(
    'template-list-widget',
    TEMPLATE_LIST_WIDGET_URI,
    {
      title: 'Re:port Flow テンプレート一覧 Widget',
      description:
        'search ツールの結果（テンプレート一覧）を ChatGPT 上でカード表示する Apps SDK widget。',
      mimeType: WIDGET_MIME_TYPE,
    },
    (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: WIDGET_MIME_TYPE,
          text: TEMPLATE_LIST_WIDGET_HTML,
        },
      ],
    }),
  );
};
