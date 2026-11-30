import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { deriveProjectName } from '../../../lib/scaffold/project-name.js';


describe('deriveProjectName (A-NAME)', ({ it }) => {

    it('takes the directory\'s basename', () => {
        assertEqual('my-site', deriveProjectName('my-site'));
        assertEqual('my-site', deriveProjectName('/home/me/projects/my-site'));
        assertEqual('core-only', deriveProjectName('/repo/tmp/core-only/'));
    });

    it('lowercases, turns each run of other characters into one dash, and trims dashes', () => {
        assertEqual('my-site', deriveProjectName('My Site!'));
        assertEqual('my-site-2', deriveProjectName('__My__Site 2__'));
        assertEqual('cafe-ole', deriveProjectName('Café.Olé'.normalize('NFD').replace(/\p{M}/gu, '')));
        assertEqual('a', deriveProjectName('a'));
    });

    it('allows 63 characters, the workers.dev Worker name limit, and refuses 64', () => {
        assertEqual(`a${ '1'.repeat(62) }`, deriveProjectName(`a${ '1'.repeat(62) }`));

        const error = catchError(() => deriveProjectName(`a${ '1'.repeat(63) }`));
        assertEqual('UsageError', error?.name);
    });

    it('refuses a name that doesn\'t start with a letter, naming the directory and the rule', () => {
        for (const directory of [ '2027', '!!!', '-', '1-site' ]) {
            const error = catchError(() => deriveProjectName(directory));

            assertEqual('UsageError', error?.name);
            assertMatches(`"${ directory }"`, error.message);
            assertMatches('start with a letter', error.message);
            assertMatches('Choose another directory name', error.message);
        }
    });
});

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}
