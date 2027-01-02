import { describe } from 'kixx-test';
import { assertArray, assertEqual, assertUndefined } from 'kixx-assert';

import {
    createCursorPaginationLinks,
    getCursorPaginationQueryParams,
    rethrowInvalidCursorAsBadRequest,
} from '../../../kixx/http-router/cursor-pagination.js';


describe('cursor-pagination', ({ describe }) => {

    describe('getCursorPaginationQueryParams', ({ it }) => {
        it('returns no cursor and an empty history for page one', () => {
            const result = getCursorPaginationQueryParams({});

            assertUndefined(result.cursor);
            assertArray(result.history);
            assertEqual(0, result.history.length);
        });

        it('reads a cursor and a single history value', () => {
            const result = getCursorPaginationQueryParams({ cursor: 'c2', history: '' });

            assertEqual('c2', result.cursor);
            assertEqual(JSON.stringify([ '' ]), JSON.stringify(result.history));
        });

        it('reads a repeated history, oldest first', () => {
            const result = getCursorPaginationQueryParams({ cursor: 'c3', history: [ '', 'c2' ] });

            assertEqual(JSON.stringify([ '', 'c2' ]), JSON.stringify(result.history));
        });

        it('answers 400 for an empty or repeated cursor', () => {
            for (const cursor of [ '', [ 'a', 'b' ] ]) {
                assertBadRequest(() => getCursorPaginationQueryParams({ cursor }));
            }
        });

        it('answers 400 for an empty history value after the first', () => {
            assertBadRequest(() => getCursorPaginationQueryParams({ cursor: 'c3', history: [ '', '' ] }));
        });
    });

    describe('createCursorPaginationLinks', ({ it }) => {
        it('returns no links for a list of one page', () => {
            const links = createCursorPaginationLinks({ pathname: '/list', nextCursor: null });

            assertEqual(0, Object.keys(links).length);
        });

        it('links page one to page two', () => {
            const links = createCursorPaginationLinks({ pathname: '/list', nextCursor: 'c2' });

            assertEqual('/list?cursor=c2&history=', links.nextPage);
            assertUndefined(links.previousPage);
        });

        it('links a middle page both ways', () => {
            const links = createCursorPaginationLinks({
                pathname: '/list',
                cursor: 'c3',
                history: [ '', 'c2' ],
                nextCursor: 'c4',
            });

            assertEqual('/list?cursor=c4&history=&history=c2&history=c3', links.nextPage);
            assertEqual('/list?cursor=c2&history=', links.previousPage);
        });

        it('links page two back to page one with no query', () => {
            const links = createCursorPaginationLinks({
                pathname: '/list',
                cursor: 'c2',
                history: [ '' ],
                nextCursor: null,
            });

            assertUndefined(links.nextPage);
            assertEqual('/list', links.previousPage);
        });

        it('round-trips a cursor holding reserved characters', () => {
            const links = createCursorPaginationLinks({ pathname: '/list', nextCursor: 'a+b&c=d' });
            const url = new URL(links.nextPage, 'http://localhost');

            assertEqual('a+b&c=d', url.searchParams.get('cursor'));
        });
    });

    describe('rethrowInvalidCursorAsBadRequest', ({ it }) => {
        it('turns an InvalidCursorError into a 400 that keeps its cause', () => {
            const cause = new Error('Bad cursor');
            cause.name = 'InvalidCursorError';

            const error = assertBadRequest(() => rethrowInvalidCursorAsBadRequest(cause));

            assertEqual(cause, error.cause);
        });

        it('rethrows any other error unchanged', () => {
            const cause = new Error('Disk failure');
            let caught;

            try {
                rethrowInvalidCursorAsBadRequest(cause);
            } catch (error) {
                caught = error;
            }

            assertEqual(cause, caught);
        });
    });
});

function assertBadRequest(fn) {
    let caught;

    try {
        fn();
    } catch (error) {
        caught = error;
    }

    assertEqual('BadRequestError', caught?.name);
    assertEqual(400, caught.httpStatusCode);

    return caught;
}
