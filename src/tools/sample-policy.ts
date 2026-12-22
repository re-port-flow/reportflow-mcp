/**
 * params の値の扱いを、PDF 出力系のツール説明に載せる文 (PRJ-3-2280 → PRJ-3-2717 → PRJ-3-3463)。
 *
 * 以前は「足りない値は聞く・サンプルは利用者が選んだときだけ作る」という AI への指示を
 * ここに置き、ツール説明へ載せていた。Claude コネクタディレクトリの審査基準は、ツール説明に
 * 「何をするか」だけを書き、AI の振る舞いを指示しないことを求める
 * (https://claude.com/docs/connectors/building/review-criteria の
 * 「Avoid prompt-injection patterns」)。そこで説明には事実だけを残した。
 *
 * 方針そのもの (PRJ-3-2717 の kobori 判断) は変えていない。指示は接続時の案内
 * (`src/instructions.ts` の 3 経路すべて) と `/generate_pdf` レシピの TRIAL_SAMPLE_EXCEPTION
 * が持つ。方針を変えるときはその 2 つをそろえること (sample-policy.spec.ts と
 * generate-pdf-recipe.spec.ts が固定している)。
 */
export const PARAMS_VALUE_NOTE =
  '渡した値はそのまま PDF に印字され、足りない値の補完や、実在する会社名・金額かどうかの確認は行いません。内容を確かめるためのサンプルの出力も、出力ページを消費します（複数ページのテンプレートでは、その分を消費します）。';
