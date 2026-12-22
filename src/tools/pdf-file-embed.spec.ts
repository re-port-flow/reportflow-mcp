import {
  buildPdfFileMeta,
  PDF_EMBED_MAX_BYTES,
  PDF_FILE_META_KEY,
  pdfDownloadFileName,
} from './pdf-file-embed';

describe('pdfDownloadFileName', () => {
  it.each([
    ['invoice.pdf', 'invoice.pdf'],
    ['請求書_2026年12月', '請求書_2026年12月.pdf'],
    ['REPORT.PDF', 'REPORT.PDF'],
    ['../etc/passwd', '.._etc_passwd.pdf'],
    ['a\\b:c*?"<>|.pdf', 'a_b_c______.pdf'],
    ['改行\nあり', '改行_あり.pdf'],
    ['', 'report.pdf'],
    ['..', 'report.pdf'],
    [undefined, 'report.pdf'],
  ])('%p → %p', (raw, expected) => {
    expect(pdfDownloadFileName(raw)).toBe(expected);
  });

  it('長すぎる名前は切り詰めて .pdf を付ける', () => {
    const name = pdfDownloadFileName('あ'.repeat(300));
    expect(name).toBe(`${'あ'.repeat(200)}.pdf`);
  });
});

describe('buildPdfFileMeta', () => {
  const buf = (n: number) => new Uint8Array(n).fill(1).buffer;

  it('上限は 1MB (1,048,576 バイト)', () => {
    expect(PDF_EMBED_MAX_BYTES).toBe(1_048_576);
  });

  it('上限ちょうどは本体を載せ、1 バイト超えたら載せない', () => {
    const at = buildPdfFileMeta({ data: buf(PDF_EMBED_MAX_BYTES) })[
      PDF_FILE_META_KEY
    ];
    expect(at.blob).toBe(
      Buffer.from(buf(PDF_EMBED_MAX_BYTES)).toString('base64'),
    );
    const over = buildPdfFileMeta({ data: buf(PDF_EMBED_MAX_BYTES + 1) })[
      PDF_FILE_META_KEY
    ];
    expect(over.blob).toBeUndefined();
  });

  it('本文を受け取れなかったときはリンクだけで、理由は unavailable', () => {
    expect(
      buildPdfFileMeta({ fileName: 'a.pdf', fileUrl: 'https://x/y' }),
    ).toEqual({
      [PDF_FILE_META_KEY]: {
        name: 'a.pdf',
        mimeType: 'application/pdf',
        size: 0,
        omitted: 'unavailable',
        fileUrl: 'https://x/y',
      },
    });
  });

  it('呼び出し側が渡した理由（上限超過で読まなかった）をそのまま使う', () => {
    expect(
      buildPdfFileMeta({ omitted: 'too_large' })[PDF_FILE_META_KEY].omitted,
    ).toBe('too_large');
  });

  it('上限を超える本文を渡されたら too_large、空の本文は unavailable', () => {
    expect(
      buildPdfFileMeta({ data: buf(PDF_EMBED_MAX_BYTES + 1) })[
        PDF_FILE_META_KEY
      ].omitted,
    ).toBe('too_large');
    const empty = buildPdfFileMeta({ data: new ArrayBuffer(0) })[
      PDF_FILE_META_KEY
    ];
    expect(empty.blob).toBeUndefined();
    expect(empty.omitted).toBe('unavailable');
  });
});
