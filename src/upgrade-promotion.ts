/**
 * ChatGPT App 経路のツール出力から、上流が返すアップグレードの勧誘文を取り除く (PRJ-3-2957)。
 *
 * ## なぜ要るか
 * OpenAI Plugin guidelines 5.1 は「Plugins must not display subscription plans, initiate new
 * subscriptions, or promote upgrades.」とし、許すのは「今のプランで使えない」ことの説明まで。
 * 上流 (content-service / reposts-api) の上限エラー本文には勧誘の文が入っていて、MCP は
 * それをツールの結果 (エラー文・`error.message`・JSON) にそのまま載せる。モデルへの指示
 * (`CHATGPT_SERVER_INSTRUCTIONS`) で「伝えるな」と書いても、ツールの出力そのものには残る
 * (PR #232 のレビュー指摘)。そこで ChatGPT App 経路だけ、出力の文字列から勧誘の部分を外す。
 *
 * ## 何を外し、何を残すか
 * 上限に達した理由 (code・上限ページ数) と、勧誘以外の次の手 (翌月まで待つ・既存の
 * テンプレートを削除する) は残す。外すのは「アップグレードする」の選択肢だけ。
 * 2026-11 時点の上流の文言 (develop で grep した全件):
 * - content-service `api-error-catalog.ts`:
 *   `Monthly page limit reached (N pages). Upgrade your plan or wait until next month.`
 * - content-service `error-messages.ts`:
 *   `…上限（Nページ）に達しました。プランをアップグレードするか、翌月までお待ちください。`
 *   `…個人プランでは追加購入できません。スタンダードプランにアップグレードするか、翌月までお待ちください。`
 * - content-service `design.repository.service.ts` (と MCP のテストに固定された旧文言):
 *   `テンプレート数の上限（N）に達しました。プランをアップグレードするか、既存のテンプレートを削除してください。`
 *
 * - reposts-api `design-agent-ops-quota.service.ts` (外部 AI の保存回数の月間上限。PRJ-3-3455) の最後の 1 文:
 *   `有料プランには外部の AI からの保存回数の上限がありません。料金プラン: https://re-port-flow.com/pricing`
 *   (1 文ごと外す。上限・回数が戻る日・エディタで編集できることは残る)
 *
 * **上の決まった形だけを外す**。「アップグレード」「upgrade」という語を含むだけの部分は
 * 消さない。さらに、上流のエラー本文が入る箇所にだけこれをかける: server.ts は失敗の
 * 結果 (isError) に、get_generation_status は error.message / failedFiles[].message の
 * 欄に。成功した一覧・パラメータ・編集中の文言・ファイル名など利用者のデータには触れない (消すと利用者の帳票の内容を誤って見せる。セルフレビューの
 * 指摘)。形の違う勧誘の文が上流に増えたときは、この関数に形を足す。それまでの間は
 * `CHATGPT_SERVER_INSTRUCTIONS` の「勧めは伝えない」の指示で抑える。
 * claude.ai 等ほかの経路と stdio には使わない。
 */

/** 「<X>をアップグレードするか、」「<X>にアップグレードするか、」 → 残りの選択肢だけにする */
const JA_UPGRADE_OR = /[^\s。、「」（）()"'{}:]*[をに]アップグレードするか、/g;
/** 「Upgrade your plan or wait …」 → 「Wait …」 */
const EN_UPGRADE_OR = /\bUpgrade your plan or (\p{Ll})/gu;
/**
 * 「有料プランには…上限がありません。料金プラン: <料金ページ>」 → 1 文ごと外す (PRJ-3-3455)。
 * URL は料金ページの決まった形だけ (JSON の文字列の中でも `"` や後ろの文を食べない)
 */
const JA_PAID_PLAN_PRICING =
  /\s?有料プランには[^。"]{0,60}上限がありません。料金プラン: https:\/\/re-port-flow\.com\/(?:en\/)?pricing/g;

export const stripUpgradePromotion = (text: string): string => {
  if (
    !text.includes('アップグレードするか、') &&
    !text.includes('Upgrade your plan or ') &&
    !text.includes('料金プラン: ')
  )
    return text;
  return text
    .replace(JA_PAID_PLAN_PRICING, '')
    .replace(JA_UPGRADE_OR, '')
    .replace(EN_UPGRADE_OR, (_m, c: string) => c.toUpperCase());
};

/**
 * ツール結果の中の文字列すべてに {@link stripUpgradePromotion} をかける。
 * `content[].text`・`structuredContent`・`_meta` のどこに上流の本文が入っても外れるよう、
 * 形を変えずに再帰でたどる (プレーンな JSON の値だけ。ほかの型はそのまま返す)。
 */
export const stripUpgradePromotionDeep = <T>(value: T): T => {
  if (typeof value === 'string') return stripUpgradePromotion(value) as T;
  if (Array.isArray(value))
    return value.map((v: unknown) => stripUpgradePromotionDeep(v)) as T;
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value) as unknown;
    if (proto !== Object.prototype && proto !== null) return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = stripUpgradePromotionDeep(v);
    }
    return out as T;
  }
  return value;
};
