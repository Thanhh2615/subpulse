import {
  createVodDecodeEngine,
  type VodDecodeWorkerRequest,
  type VodDecodeWorkerResult,
} from './vod-decode-engine';

interface WorkerScopeLike {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: VodDecodeWorkerResult, transfer?: Transferable[]): void;
}

function isWorkerScopeLike(value: unknown): value is WorkerScopeLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'postMessage' in value &&
    typeof Reflect.get(value, 'postMessage') === 'function'
  );
}

function isWorkerRequest(value: unknown): value is VodDecodeWorkerRequest {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const type = Reflect.get(value, 'type');
  return type === 'DECODE_WINDOW' || type === 'CANCEL_JOB' || type === 'RESET_CACHE';
}

const workerScope: unknown = globalThis;
const engine = createVodDecodeEngine();

if (isWorkerScopeLike(workerScope)) {
  workerScope.onmessage = (event: MessageEvent<unknown>): void => {
    const msg = event.data;
    if (!isWorkerRequest(msg)) {
      return;
    }
    if (msg.type === 'CANCEL_JOB') {
      engine.cancelJob(msg.jobId);
      return;
    }
    if (msg.type === 'RESET_CACHE') {
      engine.resetCache();
      return;
    }
    void engine
      .decodeWindow(msg)
      .then((result) => {
        if (
          result.ok &&
          result.pcm16k.byteLength > 0 &&
          result.pcm16k.buffer instanceof ArrayBuffer
        ) {
          workerScope.postMessage(result, [result.pcm16k.buffer]);
          return;
        }
        workerScope.postMessage(result);
      })
      .catch((err: unknown) => {
        workerScope.postMessage({
          ok: false,
          jobId: msg.jobId,
          errorCode: 'CODEC_UNSUPPORTED',
          error: err instanceof Error ? err.message : 'Unexpected VOD worker error',
        });
      });
  };
}

export {};
