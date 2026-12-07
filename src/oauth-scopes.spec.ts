import { SUPPORTED_SCOPES } from './config';
import {
  completeAuthorizeScope,
  completeRegistrationScope,
  completeRequestedScope,
  SCOPE_CHALLENGE_PARAM,
  securitySchemesForTool,
  withToolSecuritySchemes,
} from './oauth-scopes';
import { TOOL_CAPABILITIES } from './workspace-permission';

const ALL = [...SUPPORTED_SCOPES];

describe('completeRequestedScope (PRJ-3-2694)', () => {
  it('ChatGPT が実際に送った "openid profile" に pdf:generate と designs:write を補う', () => {
    // 2026-11-08 stg の reposts-api ログで実測した値。
    expect(completeRequestedScope('openid profile')).toBe(
      'openid profile designs:write pdf:generate',
    );
  });

  it('Claude が送る全 scope はそのまま（並びも変えない）', () => {
    expect(
      completeRequestedScope('openid profile designs:write pdf:generate'),
    ).toBe('openid profile designs:write pdf:generate');
    expect(
      completeRequestedScope('pdf:generate openid designs:write profile'),
    ).toBe('pdf:generate openid designs:write profile');
  });

  it('scope が無いときは全 scope にする（上流は省略を openid profile と読むため）', () => {
    expect(completeRequestedScope(undefined)).toBe(ALL.join(' '));
  });

  it('空文字は全 scope になる（要求が空でも pdf:generate の無い token を作らせない）', () => {
    expect(completeRequestedScope('')).toBe(ALL.join(' '));
  });

  it('SUPPORTED_SCOPES に無い scope は消さず、受け付けるかは上流に任せる', () => {
    expect(completeRequestedScope('openid email')).toBe(
      'openid email profile designs:write pdf:generate',
    );
  });

  it('連続した空白は詰め、重複は増やさない', () => {
    expect(completeRequestedScope('openid  profile pdf:generate')).toBe(
      'openid profile pdf:generate designs:write',
    );
  });
});

describe('completeAuthorizeScope (PRJ-3-2694)', () => {
  it('ChatGPT の "openid profile" は pdf:generate が無いので全部を補う', () => {
    expect(completeAuthorizeScope('openid profile')).toBe(
      'openid profile designs:write pdf:generate',
    );
  });

  it('省略は全部を補う（上流は省略を openid profile と読む）', () => {
    expect(completeAuthorizeScope(undefined)).toBe(ALL.join(' '));
  });

  it.each(['openid', 'profile', '', '  '])(
    'OIDC の scope だけ・空の要求 %p は全部を補う',
    (scope) => {
      expect(completeAuthorizeScope(scope)).toBe(completeRequestedScope(scope));
      expect(completeAuthorizeScope(scope)?.split(' ')).toEqual(
        expect.arrayContaining(ALL),
      );
    },
  );

  it.each([
    'openid profile pdf:generate',
    'pdf:generate',
    'openid profile designs:write pdf:generate',
    'pdf:generate  openid',
    // designs:write だけでも copy_gallery_template とデザイン編集は動いている
    'openid profile designs:write',
    'designs:write',
    // SUPPORTED_SCOPES に無い scope を含む要求も変えない
    'openid email',
  ])(
    'ツール用の scope などを含む要求 %p は変えない（登録済みの allowed_scopes を超えさせない）',
    (scope) => {
      expect(completeAuthorizeScope(scope)).toBe(scope);
    },
  );
});

describe('completeRegistrationScope (PRJ-3-2694)', () => {
  const base = {
    client_name: 'ChatGPT',
    redirect_uris: ['https://chatgpt.com/connector/oauth/abc'],
  };

  it('scope を省いた登録に全 scope を入れる（省くと上限が openid profile になる）', () => {
    expect(completeRegistrationScope(base)).toEqual({
      ...base,
      scope: ALL.join(' '),
    });
  });

  it('openid profile だけの登録に足りない scope を補う', () => {
    expect(
      completeRegistrationScope({ ...base, scope: 'openid profile' }),
    ).toEqual({ ...base, scope: 'openid profile designs:write pdf:generate' });
  });

  it('全 scope の登録は変えない', () => {
    const body = { ...base, scope: ALL.join(' ') };
    expect(completeRegistrationScope(body)).toEqual(body);
  });

  it('元の本文を書き換えない', () => {
    const body = { ...base, scope: 'openid' };
    completeRegistrationScope(body);
    expect(body.scope).toBe('openid');
  });

  it.each([
    ['数値の scope', { ...base, scope: 1 }],
    ['配列の scope', { ...base, scope: ['openid'] }],
    ['null の scope', { ...base, scope: null }],
  ])('%s は変えない（形の誤りは上流の 400 に任せる）', (_label, body) => {
    expect(completeRegistrationScope(body)).toBe(body);
  });

  it.each([null, 'text', 1, [base]])(
    'オブジェクトでない本文 %p は変えない',
    (body) => {
      expect(completeRegistrationScope(body)).toBe(body);
    },
  );
});

describe('securitySchemesForTool (PRJ-3-2694)', () => {
  const toolNames = Object.keys(TOOL_CAPABILITIES);

  it.each(toolNames)(
    '%s は oauth2 で SUPPORTED_SCOPES 全部を宣言する',
    (name) => {
      const oauth2 = securitySchemesForTool(name).find(
        (s) => s.type === 'oauth2',
      );
      expect(oauth2).toEqual({ type: 'oauth2', scopes: ALL });
    },
  );

  it('公開ツールだけが noauth を持ち、noauth を先に置く', () => {
    for (const name of toolNames) {
      const schemes = securitySchemesForTool(name);
      const isPublic = TOOL_CAPABILITIES[name] === 'public';
      expect(schemes.map((s) => s.type)).toEqual(
        isPublic ? ['noauth', 'oauth2'] : ['oauth2'],
      );
    }
  });

  it('公開ツールが 1 つ以上ある（noauth の分岐を実際に通していることの確認）', () => {
    expect(toolNames.some((name) => TOOL_CAPABILITIES[name] === 'public')).toBe(
      true,
    );
  });

  it('呼び出しごとに別の配列を返す（呼び出し側の書き換えが他のツールへ漏れない）', () => {
    const name = toolNames[0]!;
    const a = securitySchemesForTool(name);
    const b = securitySchemesForTool(name);
    expect(a).not.toBe(b);
    expect(a.find((s) => s.type === 'oauth2')).not.toBe(
      b.find((s) => s.type === 'oauth2'),
    );
  });

  it('表に無いツール名は登録時と同じく throw する（宣言漏れのまま出荷しない）', () => {
    expect(() => securitySchemesForTool('no_such_tool')).toThrow();
  });
});

describe('withToolSecuritySchemes (PRJ-3-2694)', () => {
  const name = Object.keys(TOOL_CAPABILITIES)[0]!;

  it('既存の _meta を残して securitySchemes を足す', () => {
    const config = {
      description: 'x',
      _meta: { 'openai/outputTemplate': 'ui://widget/x.html' },
    };
    const out = withToolSecuritySchemes(name, config);
    expect(out.description).toBe('x');
    expect(out._meta).toEqual({
      'openai/outputTemplate': 'ui://widget/x.html',
      securitySchemes: securitySchemesForTool(name),
    });
    // 元の config は書き換えない
    expect(config._meta).toEqual({
      'openai/outputTemplate': 'ui://widget/x.html',
    });
  });

  it('_meta が無い config にも付く', () => {
    expect(withToolSecuritySchemes(name, {})._meta).toEqual({
      securitySchemes: securitySchemesForTool(name),
    });
  });
});

describe('SCOPE_CHALLENGE_PARAM (PRJ-3-2694)', () => {
  it('SUPPORTED_SCOPES を空白区切りで引用する', () => {
    expect(SCOPE_CHALLENGE_PARAM).toBe(`scope="${ALL.join(' ')}"`);
  });
});
