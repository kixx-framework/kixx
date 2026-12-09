/**
 * Empties the integration suite's Cloudflare target: deletes the
 * `kixx-test-app` Worker (its Durable Objects go with it) and every key of
 * the two KV namespaces test-app/cloudflare-config.jsonc records. The
 * namespaces and their ids stay. It touches nothing else, and deletes
 * nothing without `--yes`.
 *
 * It needs INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN in the environment.
 * INTEGRATION_TESTS_CLOUDFLARE_ACCOUNT_ID is optional: the config records
 * the account.
 *
 * Usage: node test-app/clear-cloudflare.js --yes
 *        deno run -A test-app/clear-cloudflare.js --yes
 *
 * The operator runs this; agents and tests never do. The logic is in
 * lib/clear-test-app.js.
 */
import process from 'node:process';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { parseJsonc } from '../kixx/config/parse-jsonc.js';
import { clearTestApp } from './lib/clear-test-app.js';
import { createCloudflareApi } from './test/test-helpers/cloudflare-api.js';


async function main() {
    process.exitCode = await clearTestApp({
        argv: process.argv.slice(2),
        env: { ...process.env },
        readConfig: () => fsp.readFile(fileURLToPath(new URL('./cloudflare-config.jsonc', import.meta.url)), 'utf8'),
        parseJsonc,
        createApi: createCloudflareApi,
        print: (line) => process.stdout.write(`${ line }\n`),
    });
}

main();
