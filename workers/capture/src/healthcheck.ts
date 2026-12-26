// The capture image's HEALTHCHECK (deploy/docker/Dockerfile.capture): exit 0 when the worker's claim loop reported
// a good turn recently, 1 otherwise (src/health.ts). It reads the same environment as the worker, so it finds the
// same health file.
import { loadWorkerConfig } from './config.ts';
import { judgeHealth, readHealth, staleAfterMs } from './health.ts';

const config = loadWorkerConfig();
const verdict = judgeHealth(readHealth(config.healthFile), Date.now(), staleAfterMs(config.pollMs));
console.log(`${verdict.healthy ? 'healthy' : 'unhealthy'}: ${verdict.reason}`);
process.exit(verdict.healthy ? 0 : 1);
