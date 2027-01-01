// The registry a boot builds from the jobs the integration-probe plugin
// declares: its manifest and its real job modules. It is not a test file: the
// runner collects only `*.test.js`.
import fs from 'node:fs';

import { buildJobRegistry } from '../../../plugins/job-queue/lib/declared-jobs.js';


const PLUGIN_URL = new URL('../../../test-app/integration-probe/', import.meta.url);

/** @returns {Promise<Map<string, Object>>} */
export async function loadProbeJobRegistry() {
    const { name: owner, jobs } = JSON.parse(fs.readFileSync(new URL('plugin.json', PLUGIN_URL), 'utf8'));

    return buildJobRegistry(await Promise.all(jobs.map(async ({ name, module }) => {
        return { owner, name, module: await import(new URL(module, PLUGIN_URL).href) };
    })));
}
