import { describe } from 'kixx-test';
import { assertEqual, assertMatches, assertNotEqual } from 'kixx-assert';

import { pbkdf2HashPassword, verifyPassword } from '../../../../plugins/admin/lib/password-hashing.js';
import { catchRejection } from '../helpers/admin-context.js';


const PASSWORD = 'correct horse battery staple';


describe('password hashing', ({ it }) => {
    it('makes a PHC string that holds the algorithm, the iterations, a salt, and a hash', async () => {
        const phc = await pbkdf2HashPassword(PASSWORD, 3);

        // 16 bytes of salt and 32 of hash, in padded Base64.
        assertMatches(/^\$pbkdf2-sha512\$i=3\$[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=$/, phc);
    });

    it('derives PBKDF2-HMAC-SHA-512', async () => {
        // Derived here with the Web Crypto API, not by the module under test.
        const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('passwd'), 'PBKDF2', false, [ 'deriveBits' ]);
        const bits = await crypto.subtle.deriveBits(
            { name: 'PBKDF2', salt: new TextEncoder().encode('salt'), iterations: 1, hash: 'SHA-512' },
            key,
            256,
        );
        const expected = btoa(String.fromCharCode(...new Uint8Array(bits)));

        assertEqual(true, await verifyPassword('passwd', `$pbkdf2-sha512$i=1$${ btoa('salt') }$${ expected }`));
    });

    it('verifies the right password, and no other', async () => {
        const phc = await pbkdf2HashPassword(PASSWORD, 2);

        assertEqual(true, await verifyPassword(PASSWORD, phc));
        assertEqual(false, await verifyPassword(`${ PASSWORD } `, phc));
        assertEqual(false, await verifyPassword('wrong', phc));
    });

    it('salts each hash', async () => {
        assertNotEqual(await pbkdf2HashPassword(PASSWORD, 2), await pbkdf2HashPassword(PASSWORD, 2));
    });

    it('verifies with the iterations the hash was made with, whatever they are', async () => {
        for (const iterations of [ 1, 2, 7 ]) {
            assertEqual(true, await verifyPassword(PASSWORD, await pbkdf2HashPassword(PASSWORD, iterations)));
        }

        const phc = await pbkdf2HashPassword(PASSWORD, 2);

        assertEqual(false, await verifyPassword(PASSWORD, phc.replace('$i=2$', '$i=3$')));
    });

    it('refuses an empty password and an iteration count that isn\'t a positive integer', async () => {
        assertEqual('AssertionError', (await catchRejection(pbkdf2HashPassword('', 2)))?.name);
        assertEqual('AssertionError', (await catchRejection(pbkdf2HashPassword(PASSWORD, 0)))?.name);
        assertEqual('AssertionError', (await catchRejection(pbkdf2HashPassword(PASSWORD, 1.5)))?.name);
        assertEqual('AssertionError', (await catchRejection(pbkdf2HashPassword(PASSWORD)))?.name);
    });

    it('refuses a malformed stored hash, and never prints it', async () => {
        const malformed = [
            '',
            'plain-text',
            '$bcrypt$i=2$c2FsdA==$aGFzaA==',
            '$pbkdf2-sha512$n=2$c2FsdA==$aGFzaA==',
            '$pbkdf2-sha512$i=2$c2FsdA==',
        ];

        for (const phc of malformed) {
            const error = await catchRejection(verifyPassword(PASSWORD, phc));

            assertEqual('AssertionError', error?.name, phc);
            assertEqual(false, error.message.includes('c2FsdA=='));
            assertEqual(false, error.message.includes(PASSWORD));
        }
    });
});
