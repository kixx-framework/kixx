import { describe } from 'kixx-test';
import { assertEqual } from '../../lib/vendor/kixx-assert/mod.js';
import { hashDeployKey } from '../../lib/environments/deploy-key-hash.js';
import { generateDeployKey } from '../../../kixx/deploy-key/mod.js';


// Provisioning hashes a key it found with the devkit's own hashDeployKey(),
// and a key it generated with core's pair. A server holding either hash
// must accept the key, so the two must agree.
describe('conformance: the deploy key hash', ({ it }) => {
    it('equals the hash core\'s generateDeployKey() makes for its key', async () => {
        for (let i = 0; i < 3; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            const { key, hash } = await generateDeployKey();

            // eslint-disable-next-line no-await-in-loop
            assertEqual(hash, await hashDeployKey(key));
        }
    });
});
