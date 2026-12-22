/** `registerTool` の config のうち、title の写しに要る部分。 */
type ToolTitleConfig = {
  title?: string;
  annotations?: { title?: string };
};

/**
 * `annotations.title` をツール定義のトップレベル `title` にも写す (PRJ-3-3483)。
 *
 * Claude のコネクタ審査は全ツールに title を求めるが、申請ポータルがトップレベルと
 * `annotations.title` のどちらを見るかは公式文書に書かれていない。両方に同じ値を
 * 出しておく。登録箇所に同じ文字列を 2 回書くと片方だけ直し忘れるので、
 * 文字列は `annotations.title` にだけ書き、ここで写す。
 *
 * title が無いツールは登録時に throw する (title の無いまま出荷しない)。
 */
export const withTopLevelTitle = <C extends ToolTitleConfig>(
  name: string,
  config: C,
): C & { title: string } => {
  const title = config.annotations?.title;
  if (!title?.trim()) {
    throw new Error(`Tool ${name} has no annotations.title`);
  }
  return { ...config, title };
};
