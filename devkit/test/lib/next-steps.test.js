import { describe } from 'kixx-test';
import { assertEqual, assertFalsy, assertMatches } from '../../lib/vendor/kixx-assert/mod.js';
import { FINGERPRINT_NOTE, formatStep } from '../../lib/next-steps.js';


describe('next-steps', ({ describe }) => {

    describe('formatStep()', ({ it }) => {
        it('ends the instruction with a colon and indents each line four spaces', () => {
            assertEqual(
                'Commit the changes:\n    git add kixx.lock.json\n    git commit -m "Add the notes plugin"',
                formatStep('Commit the changes', [ 'git add kixx.lock.json', 'git commit -m "Add the notes plugin"' ]),
            );
        });

        it('formats a step with one line', () => {
            assertEqual('Start the app:\n    kixx-dev dev', formatStep('Start the app', [ 'kixx-dev dev' ]));
        });

        it('indents every line of an entry that holds more than one', () => {
            assertEqual(
                'Add this:\n    {\n        "a": 1\n    }\n    then save',
                formatStep('Add this', [ '{\n    "a": 1\n}', 'then save' ]),
            );
        });
    });

    describe('FINGERPRINT_NOTE', ({ it }) => {
        it('says what a commit does to a running environment, and how each host takes new code', () => {
            assertMatches('a new code fingerprint', FINGERPRINT_NOTE);
            assertMatches('refuses content-only publishes', FINGERPRINT_NOTE);
            assertMatches('"kixx-dev deploy -e <environment>"', FINGERPRINT_NOTE);
            assertMatches('On a Node.js or Deno host', FINGERPRINT_NOTE);
        });

        it('is one line, and names no command that is not built', () => {
            assertFalsy(FINGERPRINT_NOTE.includes('\n'));
            assertFalsy(/kixx-dev (upgrade|local publish|local seed)/.test(FINGERPRINT_NOTE));
        });
    });
});
