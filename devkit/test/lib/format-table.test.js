import { describe } from 'kixx-test';
import { assertEqual } from '../../lib/vendor/kixx-assert/mod.js';
import formatTable from '../../lib/format-table.js';


describe('formatTable()', ({ it }) => {

    it('aligns each column to its widest cell, two spaces apart', () => {
        const text = formatTable([
            [ 'NAME', 'PORT', 'RUNNING' ],
            [ 'alpha', '4001', 'yes' ],
            [ 'a-much-longer-name', '80', 'no' ],
        ]);

        assertEqual(
            [
                'NAME                PORT  RUNNING',
                'alpha               4001  yes',
                'a-much-longer-name  80    no',
                '',
            ].join('\n'),
            text,
        );
    });

    it('leaves no spaces at the end of a line', () => {
        assertEqual('A     B\nlong\n', formatTable([ [ 'A', 'B' ], [ 'long', '' ] ]));
    });

    it('formats a header alone', () => {
        assertEqual('NAME  PORT\n', formatTable([ [ 'NAME', 'PORT' ] ]));
    });
});
