import fs from 'node:fs';
import { describe } from 'kixx-test';
import { assertEqual } from '../../lib/vendor/kixx-assert/mod.js';
import { EXIT_CODES } from '../../lib/exit-codes.js';


const PUBLIC_TABLE = new URL('../../../usage-docs/kixx-dev/commands.md', import.meta.url);

// A row of the public table: | `2` | `UsageError` | Meaning. |
const TABLE_ROW_PATTERN = /^\| `(\d+)` \| `([A-Za-z]+)` \| (.+) \|$/gm;


describe('exit codes conformance with the public docs', ({ it }) => {
    it('equals the table in usage-docs/kixx-dev/commands.md', () => {
        const documented = [ ...fs.readFileSync(PUBLIC_TABLE, 'utf8').matchAll(TABLE_ROW_PATTERN) ]
            .map(([ , code, name, meaning ]) => `${ code } | ${ name } | ${ meaning }`);

        assertEqual(
            EXIT_CODES.map(({ code, name, meaning }) => `${ code } | ${ name } | ${ meaning }`).join('\n'),
            documented.join('\n'),
        );
    });
});
