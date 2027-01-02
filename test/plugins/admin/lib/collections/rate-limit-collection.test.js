import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';

import Logger from '../../../../../kixx/logger/logger.js';
import RateLimitRecord from '../../../../../plugins/admin/lib/collections/rate-limit-record.js';
import { breakCollection, catchRejection, useAdmin } from '../../helpers/admin-context.js';
import { describeLogged } from '../../helpers/admin-site.js';


const POLICY = { maxFailures: 3, windowSeconds: 900, cooldownSeconds: 3600 };
const LOCKED_UNTIL = '2027-01-01T00:10:00.000Z';

function makeRecord(overrides) {
    return RateLimitRecord.forWrite({
        type: 'RateLimit',
        id: 'scope',
        attributes: {
            failureCount: 1,
            windowStartDate: '2027-01-01T00:00:00.000Z',
            lockedUntilDate: LOCKED_UNTIL,
            ...overrides,
        },
    });
}

// Records failures a second apart: the store takes one write a second to a key.
async function fail(context, clock, scope, times) {
    const rateLimits = context.getCollection('RateLimit');
    let state = null;

    for (let i = 0; i < times; i += 1) {
        state = await rateLimits.recordFailure(context, scope, POLICY);
        clock.advance(1);
    }

    return state;
}


describe('RateLimit', ({ describe }) => {

    describe('collection', ({ it }) => {
        it('locks a scope at the last allowed failure, for the cooldown', async () => {
            await useAdmin(async (context, clock) => {
                const rateLimits = context.getCollection('RateLimit');

                assertEqual(false, (await rateLimits.getState(context, 'scope')).throttled);
                assertEqual(false, (await fail(context, clock, 'scope', 2)).throttled);

                const locked = await fail(context, clock, 'scope', 1);

                assertEqual(true, locked.throttled);
                assertEqual(3600, locked.retryAfterSeconds);

                const state = await rateLimits.getState(context, 'scope');

                assertEqual(true, state.throttled);
                assert(state.retryAfterSeconds > 3590 && state.retryAfterSeconds <= 3600);

                clock.advance(3600);
                assertEqual(false, (await rateLimits.getState(context, 'scope')).throttled);
                assertEqual(false, (await fail(context, clock, 'scope', 1)).throttled, 'counts from one again');
            });
        });

        it('leaves a locked scope as it is when it fails again', async () => {
            await useAdmin(async (context, clock) => {
                const rateLimits = context.getCollection('RateLimit');

                await fail(context, clock, 'scope', 3);

                const before = (await rateLimits.get(context, 'scope')).toObject();

                assertEqual(true, (await fail(context, clock, 'scope', 1)).throttled);
                assertEqual(JSON.stringify(before), JSON.stringify((await rateLimits.get(context, 'scope')).toObject()));
            });
        });

        it('forgets failures a window after the last one, and each failure starts the window again', async () => {
            await useAdmin(async (context, clock) => {
                const rateLimits = context.getCollection('RateLimit');

                await fail(context, clock, 'scope', 1);
                clock.advance(890);
                await fail(context, clock, 'scope', 1);
                clock.advance(890);
                assertEqual(2, (await rateLimits.get(context, 'scope')).get('failureCount'));

                clock.advance(10);
                assertEqual(null, await rateLimits.get(context, 'scope'));
            });
        });

        it('counts each scope alone, and clears one', async () => {
            await useAdmin(async (context, clock) => {
                const rateLimits = context.getCollection('RateLimit');

                await fail(context, clock, 'one', 3);
                assertEqual(false, (await rateLimits.getState(context, 'two')).throttled);

                await rateLimits.clear(context, 'one');

                const state = await rateLimits.getState(context, 'one');

                assertEqual(false, state.throttled);
                assertEqual(0, state.retryAfterSeconds);
            });
        });

        it('logs a write the store refuses, without the scope, and fails nothing', async () => {
            const warnings = [];
            const logger = new Logger({
                name: 'Test',
                level: 'WARN',
                writer: { write: (...args) => warnings.push(args) },
            });

            await useAdmin(async (context, clock) => {
                const rateLimits = context.getCollection('RateLimit');

                await rateLimits.recordFailure(context, 'the-scope', POLICY);

                // In the same second, which the store refuses.
                const state = await rateLimits.recordFailure(context, 'the-scope', POLICY);

                assertEqual(false, state.throttled);
                assertEqual(0, state.retryAfterSeconds);
                assertEqual(1, (await rateLimits.get(context, 'the-scope')).get('failureCount'));

                breakCollection(context, 'RateLimit', 'delete');
                await rateLimits.clear(context, 'the-scope');

                clock.advance(1);
                await rateLimits.recordFailure(context, 'the-scope', POLICY);
                assertEqual(2, (await rateLimits.get(context, 'the-scope')).get('failureCount'), 'counts on');
            }, { logger });

            const logged = describeLogged(warnings);

            assertEqual(2, warnings.length);
            assertMatches('rate limit failure not counted', logged);
            assertMatches('429 Too Many Requests', logged);
            assertMatches('rate limit not cleared', logged);
            assertEqual(false, logged.includes('the-scope'));
        });

        it('requires a scope and a whole policy', async () => {
            await useAdmin(async (context) => {
                const rateLimits = context.getCollection('RateLimit');

                for (const method of [ 'getState', 'recordFailure', 'clear' ]) {
                    assertEqual('AssertionError', (await catchRejection(rateLimits[method](context, '', POLICY)))?.name);
                }

                for (const setting of Object.keys(POLICY)) {
                    const policy = { ...POLICY, [setting]: 0 };

                    assertEqual('AssertionError', (await catchRejection(rateLimits.recordFailure(context, 'scope', policy)))?.name);
                }

                assertEqual('AssertionError', (await catchRejection(rateLimits.recordFailure(context, 'scope')))?.name);
            });
        });
    });

    describe('record', ({ it }) => {
        it('is locked until its date, and counts the seconds left, rounded up', () => {
            const before = new Date('2027-01-01T00:09:58.500Z');
            const at = new Date(LOCKED_UNTIL);

            assertEqual(true, makeRecord().isLocked(before));
            assertEqual(2, makeRecord().retryAfterSeconds(before));
            assertEqual(false, makeRecord().isLocked(at));
            assertEqual(0, makeRecord().retryAfterSeconds(at));
            assertEqual(false, makeRecord({ lockedUntilDate: null }).isLocked(before));
            assertEqual(0, makeRecord({ lockedUntilDate: null }).retryAfterSeconds(before));
        });

        it('counts a failure in place', () => {
            const record = makeRecord();

            assertEqual(2, record.incrementFailureCount());
            assertEqual(2, record.get('failureCount'));
        });

        it('names every invalid attribute', () => {
            let error = null;

            makeRecord().validate();
            makeRecord({ lockedUntilDate: null }).validate();

            try {
                makeRecord({ failureCount: '1', windowStartDate: null, lockedUntilDate: 'x' }).validate();
            } catch (caught) {
                error = caught;
            }

            assertEqual(
                'failureCount,windowStartDate,lockedUntilDate',
                error?.errors.map(({ source }) => source).join(),
            );
        });
    });
});
