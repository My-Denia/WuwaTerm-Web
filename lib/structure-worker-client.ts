// Lazy Web Worker client for local browser Layer 1 structure checks via the
// shared Core Rust WASM text kernel (`structure-check-v1`).
// Supports AbortSignal cancellation (discarding stale in-flight replies) and
// fails cleanly so callers transparently fall back to POST /api/structure-checks
// during SSR, when Workers are unavailable, or on WASM load/version errors.
// Zero React imports.
import { STRUCTURE_LIMITS } from './structure-check.js';
import type {
  StructureKernelWorkerFailureReason,
  StructureKernelWorkerRequest,
  StructureKernelWorkerResponse,
} from './structure-kernel.worker.ts';
import { workbenchPath } from './ui-runtime.ts';
import type { StructureBatchResult, StructureBatchSegmentInput } from './wasm/index.mjs';

/** Pinned static asset path and manifest metadata for `wuwaterm_text_kernel_wasm.wasm`. */
export const STRUCTURE_KERNEL_WASM_PATH = '/wasm/wuwaterm_text_kernel_wasm.wasm';
export const STRUCTURE_KERNEL_VERSION = '0.1.0';
export const STRUCTURE_KERNEL_SOURCE_COMMIT = 'ce6c97d2a0bfc1a0ab38373970025e939c6c6778';
export const STRUCTURE_KERNEL_WASM_SHA256 = '439c30d169a81cf31dab828071e3e85df52e6f44efa721acad957883234a3b0c';
export const STRUCTURE_KERNEL_TIMEOUT_MS = 10_000;

export type LocalStructureFailureReason =
  | 'aborted'
  | 'unavailable'
  | 'timeout'
  | 'worker_error'
  | StructureKernelWorkerFailureReason;

export type LocalStructureCheckOutcome =
  | { ok: true; result: StructureBatchResult }
  | { ok: false; reason: LocalStructureFailureReason };

export type LocalStructureChecker = (
  segments: StructureBatchSegmentInput[],
  signal?: AbortSignal,
) => Promise<LocalStructureCheckOutcome>;

export type StructureKernelClient = {
  checkBatch: LocalStructureChecker;
  dispose(): void;
};

export type StructureKernelClientOptions = {
  disableWorker?: boolean;
  wasmUrl?: string;
  expectedSha256?: string;
  expectedKernelVersion?: string;
  maxFindings?: number;
  /** Per-request timeout in ms before tearing down a hung Worker and falling back to HTTP. */
  timeoutMs?: number;
  /** Injectable Worker factory for deterministic unit testing. */
  workerFactory?: () => Worker;
};

type PendingRequest = {
  resolve: (outcome: LocalStructureCheckOutcome) => void;
  cleanup: () => void;
};

/**
 * Resolve the same-origin WASM URL with self-host basePath and a short SHA-256
 * cache-busting query so browser/CDN caches track kernel updates cleanly.
 */
export function resolveStructureKernelWasmUrl(
  baseHref?: string,
  sha256 = STRUCTURE_KERNEL_WASM_SHA256,
): string | null {
  const path = `${workbenchPath(STRUCTURE_KERNEL_WASM_PATH)}?v=${sha256.slice(0, 12)}`;
  const origin = baseHref ?? (typeof window !== 'undefined' && window.location ? window.location.href : undefined);
  if (!origin) return null;
  try {
    return new URL(path, origin).href;
  } catch {
    return null;
  }
}

export function createStructureKernelClient(options: StructureKernelClientOptions = {}): StructureKernelClient {
  const expectedSha256 = options.expectedSha256 ?? STRUCTURE_KERNEL_WASM_SHA256;
  const expectedKernelVersion = options.expectedKernelVersion ?? STRUCTURE_KERNEL_VERSION;
  const maxFindings = options.maxFindings ?? STRUCTURE_LIMITS.findings;
  const timeoutMs = options.timeoutMs ?? STRUCTURE_KERNEL_TIMEOUT_MS;
  let worker: Worker | null = null;
  let workerBroken = options.disableWorker === true;
  let disposed = false;
  let nextId = 0;
  const pending = new Map<number, PendingRequest>();

  function teardownWorker(reason: LocalStructureFailureReason) {
    if (worker) {
      try { worker.terminate(); } catch { /* ignore */ }
      worker = null;
    }
    const entries = [...pending.values()];
    pending.clear();
    for (const entry of entries) {
      entry.cleanup();
      entry.resolve({ ok: false, reason });
    }
  }

  function ensureWorker(): Worker | null {
    if (disposed || workerBroken) return null;
    if (worker) return worker;
    if (!options.workerFactory && (typeof window === 'undefined' || typeof Worker === 'undefined')) {
      workerBroken = true;
      return null;
    }
    try {
      const instance = options.workerFactory
        ? options.workerFactory()
        : new Worker(new URL('./structure-kernel.worker.ts', import.meta.url), { type: 'module' });
      instance.addEventListener('message', (event: MessageEvent<StructureKernelWorkerResponse>) => {
        const payload = event.data;
        if (!payload || typeof payload.id !== 'number') return;
        const entry = pending.get(payload.id);
        if (!entry) return;
        pending.delete(payload.id);
        entry.cleanup();
        if (payload.ok) {
          entry.resolve({ ok: true, result: payload.result });
          return;
        }
        if (
          payload.reason === 'wasm_load_failed'
          || payload.reason === 'integrity_mismatch'
          || payload.reason === 'version_mismatch'
        ) {
          workerBroken = true;
          teardownWorker(payload.reason);
        }
        entry.resolve({ ok: false, reason: payload.reason });
      });
      instance.addEventListener('error', () => {
        workerBroken = true;
        teardownWorker('worker_error');
      });
      instance.addEventListener('messageerror', () => {
        workerBroken = true;
        teardownWorker('worker_error');
      });
      worker = instance;
      return worker;
    } catch {
      workerBroken = true;
      return null;
    }
  }

  return {
    checkBatch(segments: StructureBatchSegmentInput[], signal?: AbortSignal): Promise<LocalStructureCheckOutcome> {
      if (disposed || signal?.aborted) {
        return Promise.resolve({ ok: false, reason: 'aborted' });
      }
      const wasmUrl = options.wasmUrl ?? resolveStructureKernelWasmUrl(undefined, expectedSha256);
      if (!wasmUrl) {
        return Promise.resolve({ ok: false, reason: 'unavailable' });
      }
      const instance = ensureWorker();
      if (!instance) {
        return Promise.resolve({ ok: false, reason: 'unavailable' });
      }
      const id = ++nextId;
      return new Promise<LocalStructureCheckOutcome>(resolve => {
        let timerId: ReturnType<typeof globalThis.setTimeout> | null = null;
        const onAbort = () => {
          const entry = pending.get(id);
          if (!entry) return;
          pending.delete(id);
          entry.cleanup();
          resolve({ ok: false, reason: 'aborted' });
        };
        const cleanup = () => {
          signal?.removeEventListener('abort', onAbort);
          if (timerId !== null) {
            globalThis.clearTimeout(timerId);
            timerId = null;
          }
        };
        if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
          timerId = globalThis.setTimeout(() => {
            if (!pending.has(id)) return;
            workerBroken = true;
            teardownWorker('timeout');
          }, timeoutMs);
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        pending.set(id, { resolve, cleanup });
        const request: StructureKernelWorkerRequest = {
          id,
          wasmUrl,
          expectedSha256,
          expectedKernelVersion,
          segments,
          maxFindings,
        };
        try {
          instance.postMessage(request);
        } catch {
          pending.delete(id);
          cleanup();
          workerBroken = true;
          teardownWorker('worker_error');
          resolve({ ok: false, reason: 'worker_error' });
        }
      });
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      teardownWorker('aborted');
    },
  };
}
