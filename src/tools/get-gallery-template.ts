import { z } from 'zod';
import {
  getGalleryTemplateBySlug,
  GalleryTemplateNotFoundError,
} from '../gallery-client.js';
import { HttpError } from '../http.js';
import {
  COPY_PERMISSION_FACT,
  COPY_PERMISSION_NOTE,
} from './copy-gallery-template.js';
import {
  GALLERY_ACCESS_NOTE_HTTP,
  GALLERY_ACCESS_NOTE_STDIO,
} from './gallery-access-note.js';

/** 説明本文。認証の要否の一文だけを接続の種類で差し替える (PRJ-3-3341)。 */
const getGalleryDescription = (accessNote: string): string =>
  `公開テンプレートギャラリーのテンプレート詳細を slug で取得します（${accessNote}）。` +
  '説明全文・カテゴリ・タグ・サムネイルURL・テンプレート版・複製実績数・作成者名を返します。slug は search_gallery_templates の結果に含まれます。ギャラリーのテンプレートはワークスペースの外にあるため、この slug では PDF を出力できません。PDF の出力に使えるのは、copy_gallery_template でワークスペースへ複製したあとの designId です。' +
  COPY_PERMISSION_FACT;

/**
 * 公開テンプレートギャラリーの詳細取得ツール (stdio は認証不要、HTTP は連携が要る)。
 * search_gallery_templates で得た slug の詳細 (全文説明・版・作成者名等) を返す。
 */
export const getGalleryTemplateTool = {
  name: 'get_gallery_template',
  /** stdio 向け。 */
  description: getGalleryDescription(GALLERY_ACCESS_NOTE_STDIO),
  /** HTTP 向け (PRJ-3-3341)。 */
  httpDescription: getGalleryDescription(GALLERY_ACCESS_NOTE_HTTP),
};

export const getGalleryTemplateInputSchema = {
  slug: z
    .string()
    .min(1)
    .describe(
      'テンプレートの slug（search_gallery_templates の結果に含まれる識別子）',
    ),
};

export type GetGalleryTemplateInput = {
  slug: string;
};

export type GetGalleryTemplateResult = {
  content: [{ type: 'text'; text: string }];
  isError?: true;
};

export const handleGetGalleryTemplate = async (
  input: GetGalleryTemplateInput,
): Promise<GetGalleryTemplateResult> => {
  try {
    const detail = await getGalleryTemplateBySlug(input.slug);
    const payload = {
      slug: detail.slug,
      title: detail.title,
      description: detail.description,
      category: detail.category,
      tags: detail.tags,
      thumbnailUrl: detail.thumbnailUrl,
      duplicateCount: detail.duplicateCount,
      templateVersion: detail.version,
      ownerName: detail.ownerName,
      publishedAt: detail.createdAt,
      updatedAt: detail.updatedAt,
      // 検索・複製の応答と同じく、次の手順を応答に載せる (PRJ-3-2717)。
      // 説明文だけに書いておくと、応答を受けた時点で AI が次に何をするかが決まらない。
      nextStep:
        'このテンプレートを使う場合は、slug を copy_gallery_template に渡して自分のワークスペースへ複製してください（複製は 1 テンプレートにつき 1 回だけ）。返された designId と version で get_design_parameters → generate_pdf_sync へ進みます。' +
        COPY_PERMISSION_NOTE,
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    };
  } catch (err) {
    if (err instanceof GalleryTemplateNotFoundError) {
      return {
        content: [
          {
            type: 'text',
            text: `エラー: ${err.message}。slug が正しいか search_gallery_templates で探し直してください。`,
          },
        ],
        isError: true,
      };
    }
    const message =
      err instanceof HttpError
        ? `ギャラリー API がエラーを返しました: ${err.message}`
        : `ギャラリー API に到達できませんでした: ${err instanceof Error ? err.message : String(err)}。HTTP エラー (404 等) ではなく接続自体が失敗しています。`;
    return {
      content: [{ type: 'text', text: `エラー: ${message}` }],
      isError: true,
    };
  }
};
