// The worker's side of the export job API (apps/server/src/exports/routes.ts): same server, same capture token
// and error handling as captures and checks (../client.ts). Clips go up one per request.
import {
  EXPORT_CLAIM_PATH,
  exportJobApiPath,
  type ClipUpload,
  type ExportClaimResponse,
  type ExportJob,
} from '@artscii/shared/exports';
import { createApi, ServerUnreachable, type HeldResult } from '../client.ts';

export interface ExportClient {
  claim(workerId: string): Promise<ExportJob | null>;
  heartbeat(jobId: string, workerId: string): Promise<HeldResult>;
  uploadClip(jobId: string, upload: ClipUpload): Promise<HeldResult>;
  complete(jobId: string, workerId: string): Promise<HeldResult>;
  fail(jobId: string, workerId: string, error: string, retry: boolean): Promise<HeldResult>;
}

export function createExportClient(
  serverUrl: string,
  fetchImpl: typeof fetch = fetch,
  token: string | null = null,
): ExportClient {
  const { post, held, errorOf } = createApi(serverUrl, fetchImpl, token);
  return {
    async claim(workerId) {
      const { status, json } = await post(EXPORT_CLAIM_PATH, { workerId });
      if (status !== 200) {
        throw new ServerUnreachable(
          `The server answered ${status} to an export claim: ${errorOf(json)}`,
        );
      }
      return (json as ExportClaimResponse).job;
    },
    heartbeat: (jobId, workerId) => held(exportJobApiPath(jobId, 'heartbeat'), { workerId }),
    uploadClip: (jobId, upload) => held(exportJobApiPath(jobId, 'clips'), upload),
    complete: (jobId, workerId) => held(exportJobApiPath(jobId, 'complete'), { workerId }),
    fail: (jobId, workerId, error, retry) =>
      held(exportJobApiPath(jobId, 'fail'), { workerId, error: error.slice(0, 2000), retry }),
  };
}
