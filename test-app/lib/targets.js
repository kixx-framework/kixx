/**
 * The base URL of each named target of the integration suite. The runner's
 * `--local`, `--cloudflare`, `--nodejs`, and `--deno` options choose one,
 * and deploy-cloudflare.js records the `cloudflare` one as the deployed test
 * app's site origin.
 *
 * The cloudflare URL is the `kixx-test-app` Worker on the operator's test
 * account. The nodejs and deno URLs are the test host that the planning
 * repository's test-host/ tool provisions; the operator confirms each one
 * when a test app is first deployed to it. The local target is the test app
 * running on this machine with production settings, not in development mode.
 */
export const NAMED_TARGET_BASE_URLS = new Map([
    [ 'local', 'http://localhost:2026/' ],
    [ 'cloudflare', 'https://kixx-test-app.kixx.workers.dev/' ],
    [ 'nodejs', 'https://nodejs-test.kixxframework.dev/' ],
    [ 'deno', 'https://deno-test.kixxframework.dev/' ],
]);
