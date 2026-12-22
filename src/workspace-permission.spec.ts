import {
  applyCapabilities,
  capabilitiesForRole,
  capabilitiesForRoleAndPlan,
  isDesignEditPlanType,
  PUBLIC_CAPABILITIES,
  requiredCapabilityForResource,
  requiredCapabilityForTool,
  RESOURCE_CAPABILITIES,
  roleFromAuthTypeCode,
  sameCapabilities,
  TOOL_CAPABILITIES,
  UnknownCapabilitySubjectError,
  type CapabilityToggle,
  type WorkspaceCapability,
  type WorkspaceRole,
} from './workspace-permission';

describe('roleFromAuthTypeCode', () => {
  it.each([
    ['001', 'ADMIN'],
    ['002', 'WRITE'],
    ['003', 'READ'],
    ['004', 'UNREAD'],
  ] as const)('%s → %s', (code, expected) => {
    expect(roleFromAuthTypeCode(code)).toBe(expected);
  });

  it('前後の空白は正規化する（char(3) の表記ゆれで ADMIN が権限を失わない）', () => {
    expect(roleFromAuthTypeCode(' 001 ')).toBe('ADMIN');
  });

  // 未知値を許可側へ倒さない（親タスク Must の fail-closed）。
  it.each([
    ['005', '将来 reposts-api に増えたロール'],
    ['', '空文字'],
    ['ADMIN', 'コードではなく名前'],
    ['1', 'ゼロ埋めなし'],
  ])('未知のコード %s は UNKNOWN (%s)', (code) => {
    expect(roleFromAuthTypeCode(code)).toBe('UNKNOWN');
  });

  // `Object.prototype` 由来のキーで「未知は UNKNOWN」が崩れないこと。
  // 素の索引参照だと `constructor` は `Object` 関数を返し `?? 'UNKNOWN'` を
  // 素通りする（CodeRabbit の指摘で発見・再現確認済み）。
  it.each([
    'constructor',
    'toString',
    'valueOf',
    '__proto__',
    'hasOwnProperty',
  ])('プロトタイプ継承キー "%s" も UNKNOWN', (code) => {
    expect(roleFromAuthTypeCode(code)).toBe('UNKNOWN');
  });

  it.each<[string, unknown]>([
    ['キー欠落', undefined],
    ['null', null],
    ['数値', 1],
    ['オブジェクト', { authTypeCode: '001' }],
    ['配列', ['001']],
  ])('文字列でない値 (%s) は UNKNOWN', (_label, raw) => {
    expect(roleFromAuthTypeCode(raw)).toBe('UNKNOWN');
  });
});

describe('capabilitiesForRole（ST-1 確定マトリクス）', () => {
  // 仕様変更 (PRJ-3-3505): 公開フォームの実行用に authenticated を追加（UNKNOWN には付けない）
  const expected: Record<WorkspaceRole, WorkspaceCapability[]> = {
    ADMIN: [
      'public',
      'authenticated',
      'workspace.read',
      'workspace.generate',
      'workspace.write',
    ],
    WRITE: [
      'public',
      'authenticated',
      'workspace.read',
      'workspace.generate',
      'workspace.write',
    ],
    // ST-1 判断1 = 案A: READ にも PDF 生成を許可する（Web UI の既存仕様に揃える）。
    READ: ['public', 'authenticated', 'workspace.read', 'workspace.generate'],
    UNREAD: ['public', 'authenticated'],
    UNKNOWN: ['public'],
  };

  it.each(Object.keys(expected) as WorkspaceRole[])(
    '%s の capability 集合が確定表と完全一致する',
    (role) => {
      expect([...capabilitiesForRole(role)].sort()).toEqual(
        [...expected[role]].sort(),
      );
    },
  );

  it('READ は workspace.write を持たない（copy_gallery_template が唯一の差）', () => {
    expect(capabilitiesForRole('READ').has('workspace.write')).toBe(false);
  });

  // 仕様変更 (PRJ-3-3505): UNREAD はログイン済みなので authenticated が加わり、底は UNKNOWN だけ
  it('UNKNOWN は public だけ（未認証と同じ底）', () => {
    expect(
      sameCapabilities(capabilitiesForRole('UNKNOWN'), PUBLIC_CAPABILITIES),
    ).toBe(true);
  });

  // 空集合にすると `public` すら落ち、認証と無関係な公開ギャラリーツールまで
  // 消える。fail-closed の写り先は「public のみ」であって「全部拒否」ではない。
  it('表に無い値を渡されても空集合にはせず public を残す', () => {
    const bogus = 'NOT_A_ROLE' as unknown as WorkspaceRole;
    expect([...capabilitiesForRole(bogus)]).toEqual(['public']);
  });

  it.each(['constructor', 'toString', '__proto__'])(
    'プロトタイプ継承キー "%s" でも public のみ',
    (key) => {
      const bogus = key as unknown as WorkspaceRole;
      expect([...capabilitiesForRole(bogus)]).toEqual(['public']);
    },
  );

  it('返す Set を書き換えても次の呼び出しに影響しない（表そのものを渡さない）', () => {
    const first = capabilitiesForRole('READ') as Set<WorkspaceCapability>;
    first.add('workspace.write');
    expect(capabilitiesForRole('READ').has('workspace.write')).toBe(false);
  });
});

describe('ChatGPT 内のデザイン編集は有効なプランだけ (PRJ-3-2704)', () => {
  // 仕様変更 (PRJ-3-3145): 白紙作成の create_blank_design も編集の書き込みとして有効なプランだけ
  const DESIGN_EDIT_TOOLS = [
    'apply_design_changes',
    'create_blank_design',
    'open_design_editor',
    'preview_design_changes',
    // 仕様変更 (PRJ-3-3371): 画像の登録も編集の書き込み
    'register_design_image',
  ];
  const toolsFor = (role: WorkspaceRole, designEditPlan: boolean): string[] => {
    const granted = capabilitiesForRoleAndPlan(role, designEditPlan);
    return Object.keys(TOOL_CAPABILITIES)
      .filter((name) => granted.has(requiredCapabilityForTool(name)))
      .sort();
  };

  it.each(['ADMIN', 'WRITE', 'READ'] as const)(
    '有効なプランが無い WS の %s には編集のツールが出ない（ほかのツールはロールどおり）',
    (role) => {
      const free = toolsFor(role, false);
      for (const name of DESIGN_EDIT_TOOLS) expect(free).not.toContain(name);
      const paid = toolsFor(role, true);
      expect(free).toEqual(paid.filter((n) => !DESIGN_EDIT_TOOLS.includes(n)));
    },
  );

  it('有効なプランでもロールの前提は外さない（READ は適用できない、UNREAD は何もできない）', () => {
    expect(toolsFor('READ', true)).toEqual(
      expect.arrayContaining(['open_design_editor', 'preview_design_changes']),
    );
    expect(toolsFor('READ', true)).not.toContain('apply_design_changes');
    for (const role of ['UNREAD', 'UNKNOWN'] as const) {
      for (const name of DESIGN_EDIT_TOOLS) {
        expect(toolsFor(role, true)).not.toContain(name);
      }
    }
  });

  it.each([
    ['01', true], // PRJ-3-3298: FREE にも開放
    ['02', true],
    ['03', true],
    ['04', true],
    ['05', true],
    ['99', false],
    ['', false],
    [null, false],
    [undefined, false],
    [2, false],
  ])(
    'isDesignEditPlanType(%p) は %p（未知の値は数えない）',
    (planType, paid) => {
      expect(isDesignEditPlanType(planType)).toBe(paid);
    },
  );
});

describe('ツール別の可視集合（role → 許可ツール名）', () => {
  // 仕様変更 (PRJ-3-2704): ChatGPT 内のデザイン編集のツールは有効なプランだけ（PRJ-3-3145 で 4 ツール）。
  // 既定は有効なプラン（従来どおり全ツール）。有効なプランが無い WS は下の describe で確かめる
  const toolsFor = (role: WorkspaceRole, designEditPlan = true): string[] => {
    const granted = capabilitiesForRoleAndPlan(role, designEditPlan);
    return Object.keys(TOOL_CAPABILITIES)
      .filter((name) => granted.has(requiredCapabilityForTool(name)))
      .sort();
  };

  const PUBLIC_TOOLS = [
    'authenticate',
    'get_gallery_template',
    'search_gallery_templates',
  ];
  // 仕様変更 (PRJ-3-3505): ログイン済みなら（UNREAD でも）使える公開フォームの 3 ツール
  const PUBLIC_FORM_TOOLS = [
    'generate_pdf_from_public_form',
    'get_public_form',
    'list_public_form_pdfs',
  ];
  const READ_TOOLS = [
    ...PUBLIC_TOOLS,
    ...PUBLIC_FORM_TOOLS,
    'download_file',
    'download_zip',
    'fetch',
    'generate_pdf_async',
    'generate_pdf_sync',
    'generate_pdfs_async',
    'generate_pdfs_sync',
    'get_design_parameters',
    'get_generation_status',
    'list_templates',
    'search',
    'suggest_params',
    // 仕様変更 (PRJ-3-2679): ChatGPT 内編集の読み取り 2 ツール（書き込まない）
    'open_design_editor',
    'preview_design_changes',
    // 仕様変更 (PRJ-3-3210): PDF ダウンロード形式の検証 2 ツール（staging の ChatGPT App 経路だけ登録）
    'pdf_download_probe',
    'pdf_download_probe_report',
    // 仕様変更 (PRJ-3-3371): 画像の受け渡しの検証（staging の ChatGPT App 経路だけ登録。保存しない）
    'image_handoff_probe',
  ].sort();

  // 仕様変更 (PRJ-3-2018): get_generation_status を追加して 15 → 16
  // 仕様変更 (PRJ-3-2679): ChatGPT 内編集の 3 ツールを追加して 16 → 19
  // （登録は HTTP の ChatGPT App 経路（`?widgets=1` または受理済みの ChatGPT 宛てトークン（`chatgpt-app` / `client_platform: chatgpt`））のときだけ。表は経路によらず 1 つ）
  // 仕様変更 (PRJ-3-3145): 白紙作成の create_blank_design を追加して 19 → 20
  // 仕様変更 (PRJ-3-3210): PDF ダウンロード形式の検証 2 ツールを追加して 20 → 22（staging だけ登録）
  // 仕様変更 (PRJ-3-3371): 画像の登録と受け渡しの検証を追加して 22 → 24（どちらも登録は環境で絞る）
  // 仕様変更 (PRJ-3-3505): 公開フォームの 3 ツールを追加して 24 → 27
  it('ADMIN / WRITE は全 27 ツール', () => {
    const all = Object.keys(TOOL_CAPABILITIES).sort();
    expect(all).toHaveLength(27);
    expect(toolsFor('ADMIN')).toEqual(all);
    expect(toolsFor('WRITE')).toEqual(all);
  });

  // 仕様変更 (PRJ-3-2679): 書き込み capability のツールが apply_design_changes で 2 つになった
  // 仕様変更 (PRJ-3-3145): 書き込みの create_blank_design も READ には出ない
  // 仕様変更 (PRJ-3-3371): 書き込みの register_design_image も READ には出ない
  it('READ は書き込みの copy_gallery_template・apply_design_changes・create_blank_design・register_design_image だけが欠ける', () => {
    expect(toolsFor('READ')).toEqual(READ_TOOLS);
    expect(toolsFor('READ')).not.toContain('copy_gallery_template');
    expect(toolsFor('READ')).not.toContain('apply_design_changes');
    expect(toolsFor('READ')).not.toContain('create_blank_design');
    expect(toolsFor('READ')).not.toContain('register_design_image');
  });

  it('UNKNOWN は公開ギャラリー 2 種 + authenticate だけ（ST-1 判断3）', () => {
    expect(toolsFor('UNKNOWN')).toEqual([...PUBLIC_TOOLS].sort());
  });

  // 仕様変更 (PRJ-3-3505): UNREAD は公開フォームの 3 ツールだけが増える
  it('UNREAD は UNKNOWN の 3 ツール + 公開フォームの 3 ツールだけ', () => {
    expect(toolsFor('UNREAD')).toEqual(
      [...PUBLIC_TOOLS, ...PUBLIC_FORM_TOOLS].sort(),
    );
  });
});

describe('requiredCapabilityForTool / ForResource', () => {
  it('表にあるツールは capability を返す', () => {
    expect(requiredCapabilityForTool('copy_gallery_template')).toBe(
      'workspace.write',
    );
    expect(requiredCapabilityForTool('download_zip')).toBe('workspace.read');
    expect(requiredCapabilityForTool('get_generation_status')).toBe(
      'workspace.read',
    );
  });

  // 既定を「許可」にしないことの確認。表に載せ忘れたツールは登録時に落ちる。
  it('表に無いツール名は UnknownCapabilitySubjectError', () => {
    expect(() => requiredCapabilityForTool('delete_everything')).toThrow(
      UnknownCapabilitySubjectError,
    );
  });

  it.each(['constructor', 'toString', 'valueOf', '__proto__'])(
    'プロトタイプ継承キー "%s" のツール名も throw する（関数を返さない）',
    (name) => {
      expect(() => requiredCapabilityForTool(name)).toThrow(
        UnknownCapabilitySubjectError,
      );
    },
  );

  it.each(['constructor', 'toString', '__proto__'])(
    'プロトタイプ継承キー "%s" のリソース名も throw する',
    (name) => {
      expect(() => requiredCapabilityForResource(name)).toThrow(
        UnknownCapabilitySubjectError,
      );
    },
  );

  it('表に無いリソース名も UnknownCapabilitySubjectError', () => {
    expect(() => requiredCapabilityForResource('unknown-resource')).toThrow(
      UnknownCapabilitySubjectError,
    );
  });

  it('ワークスペース API を叩くリソースは workspace.read、静的リソースは public', () => {
    expect(RESOURCE_CAPABILITIES['designs']).toBe('workspace.read');
    expect(RESOURCE_CAPABILITIES['design-parameters']).toBe('workspace.read');
    expect(RESOURCE_CAPABILITIES['errors']).toBe('public');
    expect(RESOURCE_CAPABILITIES['server-info']).toBe('public');
    // widget 経路 (ChatGPT App) だけ権限集合がずれないよう、同じ表から引く。
    expect(RESOURCE_CAPABILITIES['template-list-widget']).toBe('public');
  });
});

describe('sameCapabilities', () => {
  it('中身が同じなら参照が違っても true', () => {
    expect(
      sameCapabilities(
        new Set(['public', 'workspace.read']),
        new Set(['workspace.read', 'public']),
      ),
    ).toBe(true);
  });

  it('件数が同じでも中身が違えば false', () => {
    expect(
      sameCapabilities(
        new Set(['workspace.read']),
        new Set(['workspace.write']),
      ),
    ).toBe(false);
  });

  it('部分集合は false（縮小も変化として検出する）', () => {
    expect(
      sameCapabilities(
        new Set(['public', 'workspace.read']),
        new Set(['public']),
      ),
    ).toBe(false);
  });
});

describe('applyCapabilities', () => {
  const toggle = (enabled: boolean): CapabilityToggle => {
    const state = {
      enabled,
      enable: () => {
        state.enabled = true;
      },
      disable: () => {
        state.enabled = false;
      },
    };
    return state;
  };

  const required = (name: string): WorkspaceCapability =>
    requiredCapabilityForTool(name);

  it('許可されないものを disable し、許可されたものを enable する', () => {
    const registrations = new Map<string, CapabilityToggle>([
      ['list_templates', toggle(true)],
      ['copy_gallery_template', toggle(true)],
      ['search_gallery_templates', toggle(false)],
    ]);

    const changed = applyCapabilities(
      registrations,
      capabilitiesForRole('READ'),
      required,
    );

    expect(changed).toBe(true);
    expect(registrations.get('list_templates')?.enabled).toBe(true);
    expect(registrations.get('copy_gallery_template')?.enabled).toBe(false);
    expect(registrations.get('search_gallery_templates')?.enabled).toBe(true);
  });

  it('状態が既に一致していれば false（無変化で list_changed を送らないため）', () => {
    const registrations = new Map<string, CapabilityToggle>([
      ['list_templates', toggle(true)],
      ['copy_gallery_template', toggle(false)],
    ]);

    expect(
      applyCapabilities(registrations, capabilitiesForRole('READ'), required),
    ).toBe(false);
  });

  it('未認証相当では workspace 系がすべて無効になる', () => {
    const registrations = new Map<string, CapabilityToggle>(
      Object.keys(TOOL_CAPABILITIES).map((name) => [name, toggle(true)]),
    );

    applyCapabilities(registrations, PUBLIC_CAPABILITIES, required);

    const enabled = [...registrations.entries()]
      .filter(([, registration]) => registration.enabled)
      .map(([name]) => name)
      .sort();
    expect(enabled).toEqual([
      'authenticate',
      'get_gallery_template',
      'search_gallery_templates',
    ]);
  });

  it('表に無い名前が混ざっていれば throw する（黙って許可しない）', () => {
    const registrations = new Map<string, CapabilityToggle>([
      ['not_in_table', toggle(true)],
    ]);
    expect(() =>
      applyCapabilities(registrations, PUBLIC_CAPABILITIES, required),
    ).toThrow(UnknownCapabilitySubjectError);
  });
});
