import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import * as objectStore from '../../../plugins/object-store/mod.js';


describe('object-store mod.js', ({ it }) => {
    // A public entry can't shrink after a release, so a new export is a
    // decision.
    it('exports exactly its two public functions', () => {
        assertEqual('getMediaLimits,uploadMedia', Object.keys(objectStore).sort().join(','));
    });
});
