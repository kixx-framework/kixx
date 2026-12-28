import { createPlatformChecks } from './lib/platform-checks.js';
import { createPortFactories } from './lib/port-factories.js';
import { PROBE_DOC_STORE_INDEXES } from '../../lib/doc-store-indexes.js';


export function register(context) {
    context.registerService('IntegrationProbe', {
        target: 'cloudflare',
        portFactories: createPortFactories({
            // The Workers scheduler is looked up when a test waits, not
            // here: reading the global at registration would throw wherever
            // it doesn't exist, as in a unit test.
            wait: (milliseconds) => scheduler.wait(milliseconds),
            createId: () => crypto.randomUUID(),
        }),
        platformChecks: createPlatformChecks({
            now: () => Date.now(),
            createId: () => crypto.randomUUID(),
            // This context holds the environment the Worker booted with, at
            // module scope. Names only.
            bootEnvironmentNames: Object.keys(context.env),
        }),
    });
}

// The app's document store gets the index set every probe engine uses on
// the same D1 database, so neither drops the other's index columns.
export function initialize(context) {
    context.getService('DocumentStore').defineIndexes(PROBE_DOC_STORE_INDEXES.map((index) => ({ ...index })));
}
