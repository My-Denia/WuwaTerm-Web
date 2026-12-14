// Lazy Web Worker client and direct Node/main-thread loader for the shared Core
// Rust WASM text kernel (`0.3.0`: `structure-check-v1`, `structured-formats-v1`,
// `consistency-lqa-v1`, `document-anchor-extract-v1`).
// Supports AbortSignal cancellation (discarding stale in-flight replies) and
// background Worker warm-up so structured exports stay inside browser transient
// user-activation windows. Zero React imports.
import { STRUCTURE_LIMITS } from './structure-check.js';
import type {
  StructureKernelWorkerFailureReason,
  TextKernelLqaScanResult,
  TextKernelWorkerRequest,
  TextKernelWorkerResponse,
} from './structure-kernel.worker.ts';
import { workbenchPath } from './ui-runtime.ts';
import {
  CONSISTENCY_LQA_VERSION,
  DOCUMENT_ANCHOR_EXTRACT_VERSION,
  SEGMENT_LIMIT,
  STRUCTURED_FORMATS_VERSION,
  STRUCTURE_CHECK_VERSION,
  loadKernel,
  type AnchorHarvest,
  type AnchorSegment,
  type FormatsExportData,
  type FormatsExportRequest,
  type FormatsParseData,
  type FormatsParseRequest,
  type FormatsResult,
  type FormatsValidateSlotsData,
  type FormatsValidateSlotsRequest,
  type LqaPlan,
  type LqaPlanRequest,
  type LqaReport,
  type LqaSnapshot,
  type ReviewResult,
  type Rfc4180FormatRowsData,
  type Rfc4180FormatRowsRequest,
  type Rfc4180ParseRowsData,
  type Rfc4180ParseRowsRequest,
  type StructureBatchResult,
  type StructureBatchSegmentInput,
  type WuwaTermTextKernel,
} from './wasm/index.mjs';

/** Pinned static asset path and manifest metadata for `wuwaterm_text_kernel_wasm.wasm`. */
export const STRUCTURE_KERNEL_WASM_PATH = '/wasm/wuwaterm_text_kernel_wasm.wasm';
export const STRUCTURE_KERNEL_VERSION = '0.3.0';
export const STRUCTURE_KERNEL_SOURCE_COMMIT = '98a0363893c6e59dcbdd97f6a6a1ba34c4f7b5d2';
export const STRUCTURE_KERNEL_WASM_SHA256 = '08b5787df6bcce2b47b43e0d7dff8c5909d6ee07de1f25646e5b5b0b098c3696';
export const STRUCTURE_KERNEL_TIMEOUT_MS = 10_000;

export const TEXT_KERNEL_REQUIRED_CAPABILITIES = [
  STRUCTURE_CHECK_VERSION,
  STRUCTURED_FORMATS_VERSION,
  CONSISTENCY_LQA_VERSION,
  DOCUMENT_ANCHOR_EXTRACT_VERSION,
] as const;

export type LocalStructureFailureReason =
  | 'aborted'
  | 'unavailable'
  | 'timeout'
  | 'worker_error'
  | StructureKernelWorkerFailureReason;

export type TextKernelOutcome<T> =
  | { ok: true; result: T }
  | { ok: false; reason: LocalStructureFailureReason };

export type LocalStructureCheckOutcome = TextKernelOutcome<StructureBatchResult>;

export type LocalStructureChecker = (
  segments: StructureBatchSegmentInput[],
  signal?: AbortSignal,
) => Promise<LocalStructureCheckOutcome>;

export type StructureKernelClient = {
  warmup(signal?: AbortSignal): Promise<TextKernelOutcome<{ version: string }>>;
  checkBatch: LocalStructureChecker;
  formatsParse(request: FormatsParseRequest, signal?: AbortSignal): Promise<TextKernelOutcome<FormatsResult<FormatsParseData>>>;
  formatsExport(request: FormatsExportRequest, signal?: AbortSignal): Promise<TextKernelOutcome<FormatsResult<FormatsExportData>>>;
  formatsValidateSlots(request: FormatsValidateSlotsRequest, signal?: AbortSignal): Promise<TextKernelOutcome<FormatsResult<FormatsValidateSlotsData>>>;
  rfc4180ParseRows(request: Rfc4180ParseRowsRequest, signal?: AbortSignal): Promise<TextKernelOutcome<FormatsResult<Rfc4180ParseRowsData>>>;
  rfc4180FormatRows(request: Rfc4180FormatRowsRequest, signal?: AbortSignal): Promise<TextKernelOutcome<FormatsResult<Rfc4180FormatRowsData>>>;
  lqaScan(
    request: LqaSnapshot,
    options?: { includeAnchorsOnConflict?: boolean; signal?: AbortSignal },
  ): Promise<TextKernelOutcome<TextKernelLqaScanResult>>;
  lqaPlan(request: LqaPlanRequest, signal?: AbortSignal): Promise<TextKernelOutcome<ReviewResult<LqaPlan>>>;
  anchorExtract(request: { segments: AnchorSegment[] }, signal?: AbortSignal): Promise<TextKernelOutcome<ReviewResult<AnchorHarvest[]>>>;
  dispose(): void;
};

export type StructureKernelClientOptions = {
  disableWorker?: boolean;
  /**
   * When true, a broken Worker is torn down and may respawn on the next call (used
   * by the shared text kernel for user-initiated retry on structured/LQA ops that
   * never fall back to HTTP). Defaults to false for Layer 1 structure checks.
   */
  allowRespawnAfterFailure?: boolean;
  wasmUrl?: string;
  expectedSha256?: string;
  expectedKernelVersion?: string;
  maxFindings?: number;
  /** Per-request timeout in ms before tearing down a hung Worker. */
  timeoutMs?: number;
  /** Injectable Worker factory for deterministic unit testing. */
  workerFactory?: () => Worker;
};

type PendingRequest = {
  resolve: (outcome: TextKernelOutcome<unknown>) => void;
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
  const allowRespawn = options.allowRespawnAfterFailure === true;
  let worker: Worker | null = null;
  let workerBroken = options.disableWorker === true;
  let disposed = false;
  let nextId = 0;
  const pending = new Map<number, PendingRequest>();

  function teardownWorker(reason: LocalStructureFailureReason, markBroken: boolean) {
    if (markBroken && !allowRespawn) {
      workerBroken = true;
    }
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
      instance.addEventListener('message', (event: MessageEvent<TextKernelWorkerResponse>) => {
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
          teardownWorker(payload.reason, true);
        }
        entry.resolve({ ok: false, reason: payload.reason });
      });
      instance.addEventListener('error', () => {
        teardownWorker('worker_error', true);
      });
      instance.addEventListener('messageerror', () => {
        teardownWorker('worker_error', true);
      });
      worker = instance;
      return worker;
    } catch {
      if (!allowRespawn) workerBroken = true;
      return null;
    }
  }

  function send<T>(
    buildPayload: (base: { id: number; wasmUrl: string; expectedSha256: string; expectedKernelVersion: string }) => TextKernelWorkerRequest,
    signal?: AbortSignal,
  ): Promise<TextKernelOutcome<T>> {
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
    return new Promise<TextKernelOutcome<T>>(resolve => {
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
          teardownWorker('timeout', true);
        }, timeoutMs);
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      pending.set(id, {
        resolve: resolve as (outcome: TextKernelOutcome<unknown>) => void,
        cleanup,
      });
      const request = buildPayload({ id, wasmUrl, expectedSha256, expectedKernelVersion });
      try {
        instance.postMessage(request);
      } catch {
        pending.delete(id);
        cleanup();
        teardownWorker('worker_error', true);
        resolve({ ok: false, reason: 'worker_error' });
      }
    });
  }

  return {
    warmup(signal?: AbortSignal) {
      return send<{ version: string }>(base => ({ ...base, op: 'warmup' }), signal);
    },
    checkBatch(segments: StructureBatchSegmentInput[], signal?: AbortSignal) {
      return send<StructureBatchResult>(
        base => ({ ...base, op: 'structure_check', segments, maxFindings }),
        signal,
      );
    },
    formatsParse(request: FormatsParseRequest, signal?: AbortSignal) {
      return send<FormatsResult<FormatsParseData>>(base => ({ ...base, op: 'formats_parse', request }), signal);
    },
    formatsExport(request: FormatsExportRequest, signal?: AbortSignal) {
      return send<FormatsResult<FormatsExportData>>(base => ({ ...base, op: 'formats_export', request }), signal);
    },
    formatsValidateSlots(request: FormatsValidateSlotsRequest, signal?: AbortSignal) {
      return send<FormatsResult<FormatsValidateSlotsData>>(base => ({ ...base, op: 'formats_validate_slots', request }), signal);
    },
    rfc4180ParseRows(request: Rfc4180ParseRowsRequest, signal?: AbortSignal) {
      return send<FormatsResult<Rfc4180ParseRowsData>>(base => ({ ...base, op: 'rfc4180_parse_rows', request }), signal);
    },
    rfc4180FormatRows(request: Rfc4180FormatRowsRequest, signal?: AbortSignal) {
      return send<FormatsResult<Rfc4180FormatRowsData>>(base => ({ ...base, op: 'rfc4180_format_rows', request }), signal);
    },
    lqaScan(request: LqaSnapshot, scanOptions = {}) {
      return send<TextKernelLqaScanResult>(
        base => ({
          ...base,
          op: 'lqa_scan',
          request,
          includeAnchorsOnConflict: scanOptions.includeAnchorsOnConflict === true,
        }),
        scanOptions.signal,
      );
    },
    lqaPlan(request: LqaPlanRequest, signal?: AbortSignal) {
      return send<ReviewResult<LqaPlan>>(base => ({ ...base, op: 'lqa_plan', request }), signal);
    },
    anchorExtract(request: { segments: AnchorSegment[] }, signal?: AbortSignal) {
      return send<ReviewResult<AnchorHarvest[]>>(base => ({ ...base, op: 'anchor_extract', request }), signal);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      teardownWorker('aborted', true);
    },
  };
}

// ---- Shared runtime facade (Browser Web Worker + direct Node / no-Worker real WASM) ----

let sharedWorkerClient: StructureKernelClient | null = null;
let sharedClientOverride: StructureKernelClient | null = null;
let directKernelPromise: Promise<WuwaTermTextKernel> | null = null;

function verifyKernelInfo(kernel: WuwaTermTextKernel): void {
  const info = kernel.version();
  const caps = Array.isArray(info?.capabilities) ? info.capabilities : [];
  const hasAllCaps = TEXT_KERNEL_REQUIRED_CAPABILITIES.every(cap => caps.includes(cap));
  if (!info || info.version !== STRUCTURE_KERNEL_VERSION || info.segment_limit !== SEGMENT_LIMIT || !hasAllCaps) {
    throw new Error(`Unexpected WASM kernel version: ${JSON.stringify(info)}`);
  }
}

async function loadDirectWasmKernel(): Promise<WuwaTermTextKernel> {
  if (directKernelPromise) return directKernelPromise;
  const promise = (async () => {
    // Node.js runtime (unit tests, scripts, server-side): load the committed WASM binary directly.
    if (typeof window === 'undefined' && typeof process !== 'undefined' && Boolean(process.versions?.node)) {
      const fsSpec = ['node', 'fs/promises'].join(':');
      const cryptoSpec = ['node', 'crypto'].join(':');
      const urlSpec = ['node', 'url'].join(':');
      const pathSpec = ['node', 'path'].join(':');
      const [{ readFile }, { createHash }, { fileURLToPath }, { dirname, join }] = await Promise.all([
        import(/* @vite-ignore */ /* webpackIgnore: true */ fsSpec) as Promise<typeof import('node:fs/promises')>,
        import(/* @vite-ignore */ /* webpackIgnore: true */ cryptoSpec) as Promise<typeof import('node:crypto')>,
        import(/* @vite-ignore */ /* webpackIgnore: true */ urlSpec) as Promise<typeof import('node:url')>,
        import(/* @vite-ignore */ /* webpackIgnore: true */ pathSpec) as Promise<typeof import('node:path')>,
      ]);
      const wasmPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'wasm', 'wuwaterm_text_kernel_wasm.wasm');
      const bytes = await readFile(wasmPath);
      const actualSha = createHash('sha256').update(bytes).digest('hex');
      if (actualSha !== STRUCTURE_KERNEL_WASM_SHA256) {
        throw new Error('WASM SHA-256 mismatch');
      }
      const kernel = await loadKernel(bytes);
      verifyKernelInfo(kernel);
      return kernel;
    }

    // Browser without Web Worker support: fetch and verify the same-origin WASM binary directly.
    const wasmUrl = resolveStructureKernelWasmUrl();
    if (!wasmUrl || typeof fetch === 'undefined') {
      throw new Error('WASM kernel unavailable');
    }
    const response = await fetch(wasmUrl, { credentials: 'same-origin' });
    if (!response.ok) {
      throw new Error(`WASM fetch failed with HTTP ${response.status}`);
    }
    const bytes = await response.arrayBuffer();
    if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
      throw new Error('Web Crypto subtle.digest unavailable for WASM verification');
    }
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    const actualSha = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    if (actualSha !== STRUCTURE_KERNEL_WASM_SHA256) {
      throw new Error('WASM SHA-256 mismatch');
    }
    const kernel = await loadKernel(bytes);
    verifyKernelInfo(kernel);
    return kernel;
  })();

  directKernelPromise = promise;
  try {
    return await promise;
  } catch (error) {
    if (directKernelPromise === promise) directKernelPromise = null;
    throw error;
  }
}

function hasInconsistencyConflict(report: LqaReport): boolean {
  for (const variantMap of Object.values(report.variants)) {
    if (Object.keys(variantMap).length >= 2) return true;
  }
  return false;
}

function canUseBrowserWorker(): boolean {
  return typeof window !== 'undefined' && typeof Worker !== 'undefined';
}

function getSharedWorkerClient(): StructureKernelClient {
  sharedWorkerClient ??= createStructureKernelClient({ allowRespawnAfterFailure: true });
  return sharedWorkerClient;
}

/**
 * Installs or clears a custom `StructureKernelClient` override for deterministic
 * unit tests (e.g. simulating Worker load failures or out-of-order async replies).
 */
export function setSharedTextKernelClientOverride(client: StructureKernelClient | null): void {
  sharedClientOverride = client;
}

/**
 * Best-effort background warm-up of the shared WASM Worker in browser sessions.
 * Safe no-op in Node/SSR and never throws.
 */
export function warmupTextKernel(): void {
  if (!canUseBrowserWorker()) return;
  void getSharedWorkerClient().warmup().catch(() => {});
}

export class TextKernelUnavailableError extends Error {
  readonly code = 'structured_kernel_unavailable' as const;
  readonly reason: LocalStructureFailureReason;
  constructor(reason: LocalStructureFailureReason, message?: string) {
    super(message ?? `WASM text kernel unavailable (${reason})`);
    this.name = 'TextKernelUnavailableError';
    this.reason = reason;
  }
}

async function runSharedOp<T>(
  workerCall: (client: StructureKernelClient) => Promise<TextKernelOutcome<T>>,
  directCall: (kernel: WuwaTermTextKernel) => T,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw new TextKernelUnavailableError('aborted', 'Operation aborted');
  }
  if (sharedClientOverride) {
    const out = await workerCall(sharedClientOverride);
    if (!out.ok) {
      throw new TextKernelUnavailableError(out.reason);
    }
    return out.result;
  }
  if (canUseBrowserWorker()) {
    const out = await workerCall(getSharedWorkerClient());
    if (!out.ok) {
      throw new TextKernelUnavailableError(out.reason);
    }
    return out.result;
  }
  let kernel: WuwaTermTextKernel;
  try {
    kernel = await loadDirectWasmKernel();
  } catch (error) {
    throw new TextKernelUnavailableError(
      'wasm_load_failed',
      error instanceof Error ? error.message : 'WASM kernel load failed',
    );
  }
  if (signal?.aborted) {
    throw new TextKernelUnavailableError('aborted', 'Operation aborted');
  }
  try {
    return directCall(kernel);
  } catch (error) {
    throw new TextKernelUnavailableError(
      'execution_failed',
      error instanceof Error ? error.message : 'WASM kernel execution failed',
    );
  }
}

export function wasmFormatsParse(
  request: FormatsParseRequest,
  signal?: AbortSignal,
): Promise<FormatsResult<FormatsParseData>> {
  return runSharedOp(
    client => client.formatsParse(request, signal),
    kernel => kernel.formatsParse(request),
    signal,
  );
}

export function wasmFormatsExport(
  request: FormatsExportRequest,
  signal?: AbortSignal,
): Promise<FormatsResult<FormatsExportData>> {
  return runSharedOp(
    client => client.formatsExport(request, signal),
    kernel => kernel.formatsExport(request),
    signal,
  );
}

export function wasmFormatsValidateSlots(
  request: FormatsValidateSlotsRequest,
  signal?: AbortSignal,
): Promise<FormatsResult<FormatsValidateSlotsData>> {
  return runSharedOp(
    client => client.formatsValidateSlots(request, signal),
    kernel => kernel.formatsValidateSlots(request),
    signal,
  );
}

export function wasmRfc4180ParseRows(
  request: Rfc4180ParseRowsRequest,
  signal?: AbortSignal,
): Promise<FormatsResult<Rfc4180ParseRowsData>> {
  return runSharedOp(
    client => client.rfc4180ParseRows(request, signal),
    kernel => kernel.rfc4180ParseRows(request),
    signal,
  );
}

export function wasmRfc4180FormatRows(
  request: Rfc4180FormatRowsRequest,
  signal?: AbortSignal,
): Promise<FormatsResult<Rfc4180FormatRowsData>> {
  return runSharedOp(
    client => client.rfc4180FormatRows(request, signal),
    kernel => kernel.rfc4180FormatRows(request),
    signal,
  );
}

export function wasmLqaScan(
  request: LqaSnapshot,
  options: { includeAnchorsOnConflict?: boolean; signal?: AbortSignal } = {},
): Promise<TextKernelLqaScanResult> {
  return runSharedOp(
    client => client.lqaScan(request, options),
    kernel => {
      const scan = kernel.lqaScan(request);
      let anchors: ReviewResult<AnchorHarvest[]> | null = null;
      if (options.includeAnchorsOnConflict && scan.ok && hasInconsistencyConflict(scan.data)) {
        anchors = kernel.anchorExtract({
          segments: request.segments.map(seg => ({
            source_text: seg.source,
            target_text: seg.target,
          })),
        });
      }
      return { scan, anchors };
    },
    options.signal,
  );
}

export function wasmLqaPlan(
  request: LqaPlanRequest,
  signal?: AbortSignal,
): Promise<ReviewResult<LqaPlan>> {
  return runSharedOp(
    client => client.lqaPlan(request, signal),
    kernel => kernel.lqaPlan(request),
    signal,
  );
}

export function wasmAnchorExtract(
  request: { segments: AnchorSegment[] },
  signal?: AbortSignal,
): Promise<ReviewResult<AnchorHarvest[]>> {
  return runSharedOp(
    client => client.anchorExtract(request, signal),
    kernel => kernel.anchorExtract(request),
    signal,
  );
}

export function disposeSharedTextKernelClient(): void {
  if (sharedWorkerClient) {
    sharedWorkerClient.dispose();
    sharedWorkerClient = null;
  }
}
