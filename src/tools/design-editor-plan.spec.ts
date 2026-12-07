import { HttpError } from '../http';
import { PLAN_REQUIRED_MESSAGE } from '../tool-guard';
import {
  DESIGN_AGENT_OPS_PLAN_REQUIRED,
  describeApplyError,
  describeReadError,
} from './design-editor-common';

/**
 * reports-api の agent-ops がプラン不足で返す 403（PRJ-3-2704）を、権限不足の 403 と
 * 区別して伝える。MCP 側のカタログは無料プランに編集ツールを出さないが、プランが
 * 切り替わった直後（ロール・プランのキャッシュは最大 5 分）などに API で拒否されうる。
 */
describe('agent-ops のプラン不足の 403（PRJ-3-2704）', () => {
  const planRequired = () =>
    new HttpError(
      403,
      'ChatGPT からのデザイン編集は有料プランでご利用いただけます',
      {
        code: DESIGN_AGENT_OPS_PLAN_REQUIRED,
      },
    );

  it('読み取り（開く・プレビュー）はプランの案内を返す', () => {
    expect(describeReadError(planRequired())).toBe(PLAN_REQUIRED_MESSAGE);
  });

  it('適用はプランの案内と「反映されていない」を返し、結果不明にしない', () => {
    expect(describeApplyError(planRequired(), 'exec-1')).toEqual({
      text: `${PLAN_REQUIRED_MESSAGE} 変更は反映されていません。`,
      outcomeUnknown: false,
    });
  });

  it('code の無い 403 は従来どおり権限の文言（プランの案内にしない）', () => {
    const forbidden = new HttpError(403, 'Forbidden');
    expect(describeReadError(forbidden)).toContain(
      'このテンプレートを開く権限がありません',
    );
    expect(describeApplyError(forbidden, 'exec-1').text).toContain(
      'このテンプレートを編集する権限がありません',
    );
  });

  it('同じ code でも 403 以外はプランの案内にしない', () => {
    const other = new HttpError(500, 'boom', {
      code: DESIGN_AGENT_OPS_PLAN_REQUIRED,
    });
    expect(describeReadError(other)).not.toBe(PLAN_REQUIRED_MESSAGE);
  });
});
