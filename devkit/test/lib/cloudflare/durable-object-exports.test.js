import { describe } from 'kixx-test';
import { assertEqual } from '../../../lib/vendor/kixx-assert/mod.js';
import { buildDurableObjectExports } from '../../../lib/cloudflare/durable-object-exports.js';


describe('cloudflare/durable-object-exports', ({ it }) => {
    it('declares each class as a SQLite Durable Object, in declaration order', () => {
        const exports = buildDurableObjectExports([
            { owner: 'kixx', className: 'ContentAddressableIndexStore', config: 'CONTENT_STORE.durableObject', bindingName: 'A' },
            { owner: 'integration-probe', className: 'IntegrationProbeSqlStore', config: 'INTEGRATION_PROBE.sqlStore', bindingName: 'B' },
        ]);

        assertEqual(
            '{"ContentAddressableIndexStore":{"type":"durable-object","storage":"sqlite"},'
            + '"IntegrationProbeSqlStore":{"type":"durable-object","storage":"sqlite"}}',
            JSON.stringify(exports),
        );
    });

    it('marks a retired class deleted, after the live ones', () => {
        const live = [ { owner: 'kixx', className: 'IndexStore', config: 'CONTENT_STORE.durableObject', bindingName: 'A' } ];

        assertEqual(
            '{"IndexStore":{"type":"durable-object","storage":"sqlite"},"JobQueueStore":{"type":"durable-object","state":"deleted"}}',
            JSON.stringify(buildDurableObjectExports(live, [ 'JobQueueStore' ])),
        );
    });

    it('is an empty map for no classes', () => {
        assertEqual('{}', JSON.stringify(buildDurableObjectExports([])));
    });
});
