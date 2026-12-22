import { HttpError } from '../http';
import { PLAN_REQUIRED_MESSAGE } from '../tool-guard';
import {
  DESIGN_AGENT_OPS_MONTHLY_LIMIT_REACHED,
  DESIGN_AGENT_OPS_PLAN_REQUIRED,
  describeApplyError,
  describeReadError,
} from './design-editor-common';

/**
 * reports-api の agent-ops がプラン不足で返す 403（PRJ-3-2704）を、権限不足の 403 と
 * 区別して伝える。MCP 側のカタログは有効なプランが無い WS に編集ツールを出さないが、プランが
 * 切り替わった直後（ロール・プランのキャッシュは最大 5 分）などに API で拒否されうる。
 */
describe('agent-ops のプラン不足の 403（PRJ-3-2704）', () => {
  const planRequired = () =>
    new HttpError(
      403,
      'このワークスペースでは ChatGPT からのデザイン編集を利用できません',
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

/**
 * reposts-api の agent-ops が、プランの月間保存回数の上限で返す 429（PRJ-3-3455）。
 * 上流の文言（上限・回数が戻る日・エディタで編集できること）をそのまま AI に渡し、
 * executionId での再送は勧めない（今月は通らない）。
 */
describe('agent-ops の月間保存回数の上限の 429（PRJ-3-3455）', () => {
  const upstream =
    'このワークスペースのプランでは、外部の AI（ChatGPT など）からのテンプレートの保存は月 15 回までで、今月の上限に達しました。この変更は保存されていません。2027年1月1日（日本時間）に回数が戻ります。';
  const limitReached = () =>
    new HttpError(
      429,
      `[429] ${DESIGN_AGENT_OPS_MONTHLY_LIMIT_REACHED}: ${upstream}`,
      {
        code: DESIGN_AGENT_OPS_MONTHLY_LIMIT_REACHED,
      },
    );

  it('上流の文言を含め、反映されていないと確定し、再送を勧めない', () => {
    const { text, outcomeUnknown } = describeApplyError(
      limitReached(),
      'exec-1',
    );
    expect(outcomeUnknown).toBe(false);
    expect(text).toContain(upstream);
    expect(text).toContain('同じ変更を今月もう一度送っても保存されません');
    expect(text).not.toContain('exec-1');
  });

  it('code の無い 429（速度制限）は従来どおり拒否の文言', () => {
    const { text, outcomeUnknown } = describeApplyError(
      new HttpError(429, 'ThrottlerException: Too Many Requests'),
      'exec-1',
    );
    expect(outcomeUnknown).toBe(false);
    expect(text).toContain('Re:port Flow API が要求を拒否しました');
  });
});
