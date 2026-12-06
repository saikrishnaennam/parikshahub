const autocannon = require('autocannon');

const TARGET_URL = process.env.LOAD_TEST_URL ?? 'http://localhost:3003/results/lookup/SSRB26-0000001';
const CONNECTIONS = Number(process.env.LOAD_CONNECTIONS ?? 100);
const DURATION = Number(process.env.LOAD_DURATION ?? 15);

async function run() {
  console.log(`Starting Result-Day Peak Lookup Load Test -> ${TARGET_URL}`);
  console.log(`Connections: ${CONNECTIONS}, Duration: ${DURATION}s`);

  const result = await autocannon({
    url: TARGET_URL,
    connections: CONNECTIONS,
    duration: DURATION,
    headers: {
      'X-System-Time': '2030-01-01T00:00:00.000Z',
    },
  });

  console.log('\n=== Load Test Summary ===');
  console.log(`Requests/sec (avg): ${result.requests.average}`);
  console.log(`Latency p50 (ms):   ${result.latency.p50}`);
  console.log(`Latency p95 (ms):   ${result.latency.p95 ?? result.latency.p97_5}`);
  console.log(`Latency p99 (ms):   ${result.latency.p99}`);
  console.log(`Non-2xx responses:  ${result.non2xx}`);
  console.log(`Errors/Timeouts:    ${result.errors + result.timeouts}`);
}

run().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
