// Dedicated Web Worker for off-main-thread Layer 1 structure checks via the
// shared Core Rust WASM text kernel (`structure-check-v1`).
// Lazily loads, verifies, and caches a single WuwaTermTextKernel instance.
// Zero React imports.
import {
  SEGMENT_LIMIT,
  STRUCTURE_CHECK_VERSION,
  loadKernel,
  type StructureBatchResult,
  type StructureBatchSegmentInput,
  type WuwaTermTextKernel,
} from './wasm/index.mjs';

export type StructureKernelWorkerRequest = {
  id: number;
  wasmUrl: string;
  expectedSha256: string;
  expectedKernelVersion: string;
  segments: StructureBatchSegmentInput[];
  maxFindings: number;
};

export type StructureKernelWorkerFailureReason =
  | 'wasm_load_failed'
  | 'integrity_mismatch'
  | 'version_mismatch'
  | 'execution_failed';

export type StructureKernelWorkerResponse =
  | { id: number; ok: true; result: StructureBatchResult }
  | { id: number; ok: false; reason: StructureKernelWorkerFailureReason; message: string };

class KernelFailure extends Error {
  readonly reason: StructureKernelWorkerFailureReason;
  constructor(reason: StructureKernelWorkerFailureReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

let cachedKey: string | null = null;
let kernelPromise: Promise<WuwaTermTextKernel> | null = null;

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
    throw new KernelFailure('integrity_mismatch', 'Web Crypto subtle.digest unavailable for WASM verification');
  }
  try {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  } catch (error) {
    throw new KernelFailure('integrity_mismatch', error instanceof Error ? error.message : 'WASM SHA-256 digest failed');
  }
}

async function ensureKernel(
  wasmUrl: string,
  expectedSha256: string,
  expectedKernelVersion: string,
): Promise<WuwaTermTextKernel> {
  const key = `${wasmUrl}|${expectedSha256}|${expectedKernelVersion}`;
  if (kernelPromise && cachedKey === key) {
    return kernelPromise;
  }
  cachedKey = key;
  const promise = (async () => {
    let response: Response;
    try {
      response = await fetch(wasmUrl, { credentials: 'same-origin' });
    } catch (error) {
      throw new KernelFailure('wasm_load_failed', error instanceof Error ? error.message : 'WASM fetch failed');
    }
    if (!response.ok) {
      throw new KernelFailure('wasm_load_failed', `WASM fetch failed with HTTP ${response.status}`);
    }
    let bytes: ArrayBuffer;
    try {
      bytes = await response.arrayBuffer();
    } catch (error) {
      throw new KernelFailure('wasm_load_failed', error instanceof Error ? error.message : 'WASM read failed');
    }
    const actualSha256 = await sha256Hex(bytes);
    if (actualSha256 !== expectedSha256) {
      throw new KernelFailure('integrity_mismatch', 'WASM SHA-256 mismatch');
    }
    let kernel: WuwaTermTextKernel;
    try {
      kernel = await loadKernel(bytes);
    } catch (error) {
      throw new KernelFailure('wasm_load_failed', error instanceof Error ? error.message : 'WASM instantiation failed');
    }
    let info: { version?: unknown; segment_limit?: unknown } | null = null;
    try {
      info = kernel.version();
    } catch (error) {
      throw new KernelFailure('version_mismatch', error instanceof Error ? error.message : 'Kernel version probe failed');
    }
    if (
      !info
      || info.version !== expectedKernelVersion
      || info.segment_limit !== SEGMENT_LIMIT
    ) {
      throw new KernelFailure('version_mismatch', `Unexpected kernel version: ${JSON.stringify(info)}`);
    }
    return kernel;
  })();

  kernelPromise = promise;
  try {
    return await promise;
  } catch (error) {
    if (kernelPromise === promise) {
      kernelPromise = null;
      cachedKey = null;
    }
    throw error;
  }
}

self.addEventListener('message', (event: MessageEvent<StructureKernelWorkerRequest>) => {
  void (async () => {
    const { id, wasmUrl, expectedSha256, expectedKernelVersion, segments, maxFindings } = event.data;
    try {
      const kernel = await ensureKernel(wasmUrl, expectedSha256, expectedKernelVersion);
      const result = kernel.checkStructureBatch(segments, {
        maxFindings,
        includeUtf16: false,
      });
      if (!result || result.check_version !== STRUCTURE_CHECK_VERSION) {
        const reply: StructureKernelWorkerResponse = {
          id,
          ok: false,
          reason: 'version_mismatch',
          message: `Unexpected check_version: ${String(result?.check_version)}`,
        };
        self.postMessage(reply);
        return;
      }
      const reply: StructureKernelWorkerResponse = { id, ok: true, result };
      self.postMessage(reply);
    } catch (error) {
      const reason: StructureKernelWorkerFailureReason = error instanceof KernelFailure
        ? error.reason
        : 'execution_failed';
      const message = error instanceof Error ? error.message : 'WASM structure check failed';
      const reply: StructureKernelWorkerResponse = { id, ok: false, reason, message };
      self.postMessage(reply);
    }
  })();
});
