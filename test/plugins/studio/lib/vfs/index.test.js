import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';
import * as vfs from '../../../../../plugins/studio/lib/vfs/index.js';


const EXPECTED_EXPORTS = [
    'VfsError',
    'checkVfsInvariants',
    'createVirtualFileSystem',
];


describe('vfs (public entry point)', ({ it }) => {

    it('exports exactly the documented API', () => {
        assertEqual(EXPECTED_EXPORTS.join(','), Object.keys(vfs).sort().join(','));
    });
});
