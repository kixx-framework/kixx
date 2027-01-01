import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy } from 'kixx-assert';

import { readCsrfToken, readInputById, readInputValues } from '../../../../test-app/test/test-helpers/html.js';


const PAGE = `
    <form>
        <input type="hidden" name="csrf_token" value="first">
        <input
            class="field__input"
            value="/a?b=1&amp;c=&quot;2&quot;&#39;"
            id="link"
            readonly
        >
        <input name="item" value="one"><input value="two" name="item">
        <input name="item">
        <input type="hidden" name="csrf_token" value="second">
    </form>
`;


describe('integration suite: reading a page\'s inputs', ({ it }) => {
    it('lists the values of a name, in the page\'s order', () => {
        assertEqual('one|two|', readInputValues(PAGE, 'item').join('|'));
        assertEqual(0, readInputValues(PAGE, 'other').length);
    });

    it('finds an input by its id, and decodes its value', () => {
        assertEqual('/a?b=1&c="2"\'', readInputById(PAGE, 'link'));
        assertEqual(null, readInputById(PAGE, 'other'));
    });

    it('takes the first CSRF token', () => {
        assertEqual('first', readCsrfToken(PAGE));
    });

    it('shows no part of a page with no CSRF token', () => {
        for (const html of [ '<p>made-up-secret</p>', '<input name="csrf_token" value=""><p>made-up-secret</p>' ]) {
            let caught;

            try {
                readCsrfToken(html);
            } catch (error) {
                caught = error;
            }

            assert(caught, 'no error');
            assertFalsy(`${ caught.message } ${ caught.cause?.message }`.includes('made-up-secret'));
        }
    });
});
