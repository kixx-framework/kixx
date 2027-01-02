import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import isJsonPathRequest from '../../../../plugins/admin/lib/is-json-path-request.js';


describe('isJsonPathRequest()', ({ it }) => {
    it('goes by the end of the pathname, in any case', () => {
        for (const [ path, expected ] of [
            [ '/admin/invites.json', true ],
            [ '/admin/invites.JSON?page=2', true ],
            [ '/admin/invites', false ],
            [ '/admin/json', false ],
            [ '/admin/invites?format=.json', false ],
            [ '/admin/invites.json/next', false ],
        ]) {
            assertEqual(expected, isJsonPathRequest({ url: new URL(path, 'https://www.example.com') }), path);
        }
    });
});
