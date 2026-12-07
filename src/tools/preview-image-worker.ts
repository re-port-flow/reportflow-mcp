import { parentPort, workerData } from 'node:worker_threads';
import type { DesignOpsPngPage } from '../design-ops-client.js';
import { compactPreviewPagesInline } from './preview-image.js';

/**
 * プレビュー画像の変換をメインスレッドの外で行うワーカー（PRJ-3-3211）。
 * `compactPreviewPages` が起動し、変換したページを 1 回だけ返して終わる。
 */
void compactPreviewPagesInline(workerData as DesignOpsPngPage[]).then((pages) =>
  parentPort?.postMessage(pages),
);
