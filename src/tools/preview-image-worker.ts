import { parentPort, workerData } from 'node:worker_threads';
import {
  compactPreviewPagesInline,
  type PreviewWorkerInput,
} from './preview-image.js';

/**
 * プレビュー画像の変換をメインスレッドの外で行うワーカー（PRJ-3-3211）。
 * `compactPreviewPages` が起動し、変換したページを 1 回だけ返して終わる。
 */
const input = workerData as PreviewWorkerInput;
void compactPreviewPagesInline(input.pages, input.options).then((pages) =>
  parentPort?.postMessage(pages),
);
