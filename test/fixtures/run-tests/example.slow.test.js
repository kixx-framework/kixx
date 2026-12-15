// Exists so test/run-tests.test.js always has a slow test file to select.
// The runner leaves *.slow.test.js files out of a run with no pathname
// argument unless --all is given.
import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';


describe('run-tests.js slow file fixture', ({ it }) => {
    it('passes', () => {
        assertEqual(1, 1);
    });
});
