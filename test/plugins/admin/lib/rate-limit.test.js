import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import { sha256Hex } from '../../../../kixx/utils/crypto.js';
import {
    checkInviteThrottle,
    checkLoginThrottle,
    checkSignupSubmissionThrottle,
    clearLoginThrottle,
    clearSignupThrottle,
    recordInviteGuess,
    recordLoginFailure,
    recordSignupFailure,
    throttleMessage,
} from '../../../../plugins/admin/lib/rate-limit.js';
import { useAdmin } from '../helpers/admin-context.js';


const IP = '203.0.113.7';
const EMAIL = 'admin@example.com';

const RATE_LIMITS = {
    login: { maxFailures: 2, windowSeconds: 100, cooldownSeconds: 200 },
    signup: { maxFailures: 3, windowSeconds: 300, cooldownSeconds: 400 },
    invite: { maxFailures: 4, windowSeconds: 500, cooldownSeconds: 600 },
};

// A context whose RateLimit collection records its calls. `states` holds the
// answer for a scope.
function createContext(states = {}) {
    const calls = [];
    const answer = (scope) => states[scope] ?? { throttled: false, retryAfterSeconds: 0 };

    return {
        calls,
        config: { env: { ADMIN: { rateLimits: RATE_LIMITS } } },
        getCollection(name) {
            assertEqual('RateLimit', name);
            return {
                async getState(_context, scope) {
                    calls.push([ 'getState', scope ]);
                    return answer(scope);
                },
                async recordFailure(_context, scope, policy) {
                    calls.push([ 'recordFailure', scope, policy ]);
                    return answer(scope);
                },
                async clear(_context, scope) {
                    calls.push([ 'clear', scope ]);
                },
            };
        },
    };
}

function listScopes(context) {
    return context.calls.map(([ , scope ]) => scope).join();
}


describe('admin rate limits', ({ describe: group }) => {

    group('scopes', ({ it }) => {
        it('limits a sign-in by address, and by address and email', async () => {
            const scopes = `login:ip:${ IP },login:ipemail:${ IP }:${ await sha256Hex(EMAIL) }`;

            for (const fn of [ checkLoginThrottle, recordLoginFailure, clearLoginThrottle ]) {
                const context = createContext();
                // eslint-disable-next-line no-await-in-loop
                await fn(context, { ip: IP }, EMAIL);
                assertEqual(scopes, listScopes(context));
            }
        });

        it('limits a sign-in by address alone when no email was sent', async () => {
            for (const email of [ undefined, null, '' ]) {
                const context = createContext();
                // eslint-disable-next-line no-await-in-loop
                await checkLoginThrottle(context, { ip: IP }, email);
                assertEqual(`login:ip:${ IP }`, listScopes(context));
            }
        });

        it('checks a sign-up against the sign-up and the invite limits', async () => {
            const context = createContext();
            await checkSignupSubmissionThrottle(context, { ip: IP });
            assertEqual(`signup:ip:${ IP },invite:ip:${ IP }`, listScopes(context));
        });

        it('counts sign-ups and invite guesses apart', async () => {
            const context = createContext();

            await recordSignupFailure(context, { ip: IP });
            await clearSignupThrottle(context, { ip: IP });
            await checkInviteThrottle(context, { ip: IP });
            await recordInviteGuess(context, { ip: IP });

            assertEqual(
                `signup:ip:${ IP },signup:ip:${ IP },invite:ip:${ IP },invite:ip:${ IP }`,
                listScopes(context),
            );
        });

        it('shares one bucket among requests with no usable address', async () => {
            for (const ip of [ null, undefined, '', '9'.repeat(101), '203.0.113.7\tx', '203.0.113.7\u0000', 'é' ]) {
                const context = createContext();
                // eslint-disable-next-line no-await-in-loop
                await checkInviteThrottle(context, { ip });
                assertEqual('invite:ip:unknown', listScopes(context));
            }

            for (const ip of [ '2001:db8:85a3:8d3:1319:8a2e:370:7348', 'fe80::1%en0', '[2001:db8::1]:4711' ]) {
                const context = createContext();
                // eslint-disable-next-line no-await-in-loop
                await checkInviteThrottle(context, { ip });
                assertEqual(`invite:ip:${ ip }`, listScopes(context));
            }
        });
    });

    group('policies', ({ it }) => {
        it('come from ADMIN.rateLimits', async () => {
            const cases = [
                [ recordLoginFailure, 'login', 2 ],
                [ recordSignupFailure, 'signup', 1 ],
                [ recordInviteGuess, 'invite', 1 ],
            ];

            for (const [ fn, name, count ] of cases) {
                const context = createContext();
                // eslint-disable-next-line no-await-in-loop
                await fn(context, { ip: IP }, EMAIL);

                assertEqual(count, context.calls.length);
                for (const [ , , policy ] of context.calls) {
                    assertEqual(RATE_LIMITS[name], policy);
                }
            }
        });
    });

    group('states', ({ it }) => {
        it('reports the stricter of two scopes', async () => {
            const context = createContext({
                [`signup:ip:${ IP }`]: { throttled: true, retryAfterSeconds: 30 },
                [`invite:ip:${ IP }`]: { throttled: true, retryAfterSeconds: 90 },
                [`login:ip:${ IP }`]: { throttled: true, retryAfterSeconds: 45 },
            });

            const signup = await checkSignupSubmissionThrottle(context, { ip: IP });
            assertEqual(true, signup.throttled);
            assertEqual(90, signup.retryAfterSeconds);

            const login = await recordLoginFailure(context, { ip: IP }, EMAIL);
            assertEqual(true, login.throttled);
            assertEqual(45, login.retryAfterSeconds);
        });

        it('locks a scope after the configured failures, until the cooldown ends', async () => {
            await useAdmin(async (context, clock) => {
                const request = { ip: IP };
                const other = 'other@example.com';

                assertEqual(false, (await recordLoginFailure(context, request, EMAIL)).throttled);
                clock.advance(1);
                assertEqual(true, (await recordLoginFailure(context, request, EMAIL)).throttled);

                // The address is locked for every account, and no other address is.
                assertEqual(true, (await checkLoginThrottle(context, request, other)).throttled);
                assertEqual(false, (await checkLoginThrottle(context, { ip: '198.51.100.1' }, EMAIL)).throttled);
                assertEqual(false, (await checkInviteThrottle(context, request)).throttled);

                // A lock clears itself when the store drops its record.
                clock.advance(RATE_LIMITS.login.cooldownSeconds + 1);
                assertEqual(false, (await checkLoginThrottle(context, request, EMAIL)).throttled);
            }, { rateLimits: RATE_LIMITS });
        });

        it('forgets earlier failures after a success', async () => {
            await useAdmin(async (context, clock) => {
                const request = { ip: IP };

                await recordLoginFailure(context, request, EMAIL);
                await clearLoginThrottle(context, request, EMAIL);
                clock.advance(1);
                assertEqual(false, (await recordLoginFailure(context, request, EMAIL)).throttled);
            }, { rateLimits: RATE_LIMITS });
        });
    });

    group('throttleMessage()', ({ it }) => {
        it('rounds up to whole minutes, and never says none', () => {
            for (const [ seconds, text ] of [ [ 0, '1 minute' ], [ 60, '1 minute' ], [ 61, '2 minutes' ], [ 900, '15 minutes' ] ]) {
                assertEqual(`Too many attempts. Please try again in ${ text }.`, throttleMessage(seconds));
            }
            assert(!throttleMessage(60).includes('minutes'));
        });
    });
});
