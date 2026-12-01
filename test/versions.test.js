import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { checkVersions, parseVersion } from '../tools/lib/version-files.js';


const REPOSITORY_DIRECTORY = fileURLToPath(new URL('../', import.meta.url));


// kixx/plugin.json holds the one Kixx version (D32). Every copy listed in
// tools/lib/version-files.js must equal it.
describe('Kixx version copies (VER-1)', ({ it }) => {
    const { version, mismatches } = checkVersions(REPOSITORY_DIRECTORY);

    it('kixx/plugin.json holds a version', () => {
        parseVersion(version);
    });

    it('every copy equals kixx/plugin.json', () => {
        const report = mismatches
            .map(({ path, field, found }) => `${ path } ${ field } is ${ JSON.stringify(found) }`)
            .join('; ');

        assertEqual(
            0,
            mismatches.length,
            `copies differ from kixx/plugin.json (${ version }): ${ report }. Run \`node tools/set-version.js <version>\``,
        );
    });
});
