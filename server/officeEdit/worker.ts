// Office 编辑的 worker 线程：解析和改写文件都在这里做。主线程（整个 AGA 的服务）不会被大文件卡住；
// 恶意的文件（zip 炸弹、上百万个元素）撑爆的只是这个线程的内存（有上限），主进程和别的任务不受影响。
// 一次一个任务：收到 { op, bytes, ext, … }，回 { ok, … } 或 { error, status, extra }，然后由主线程结束这个线程。
import { parentPort } from 'node:worker_threads';
import { applyEdits, modelOf, OfficeError } from './core.ts';

type Job =
  | { op: 'model'; bytes: Uint8Array; ext: string; sheet: number }
  | { op: 'apply'; bytes: Uint8Array; ext: string; edits: unknown };

parentPort?.on('message', async (job: Job) => {
  try {
    const bytes = Buffer.from(job.bytes.buffer, job.bytes.byteOffset, job.bytes.byteLength);
    if (job.op === 'model') {
      parentPort!.postMessage({ ok: true, model: await modelOf(bytes, job.ext, job.sheet) });
    } else {
      const r = await applyEdits(bytes, job.ext, job.edits);
      const out = new Uint8Array(r.out.buffer, r.out.byteOffset, r.out.byteLength);
      parentPort!.postMessage({ ok: true, out, warnings: r.warnings });
    }
  } catch (e: any) {
    if (e instanceof OfficeError) parentPort!.postMessage({ error: e.message, status: e.status, extra: e.extra });
    else parentPort!.postMessage({ error: 'error', status: 500, detail: String(e?.code ?? e?.message ?? e).slice(0, 200) });
  }
});
