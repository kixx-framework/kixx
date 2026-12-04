/**
 * The hash a server stores for a deploy key: SHA-256 of the key's UTF-8
 * bytes, as 64 lowercase hex characters. Core's `generateDeployKey()` makes
 * the same hash; `test/conformance/deploy-key-hash.test.js` checks they agree.
 * @module environments/deploy-key-hash
 */

import { assertNonEmptyString } from '../vendor/kixx-assert/mod.js';


/**
 * @param {string} key - The deploy key. Never print it.
 * @returns {Promise<string>} 64 lowercase hex characters
 */
export async function hashDeployKey(key) {
    assertNonEmptyString(key, 'hashDeployKey() requires a key');

    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));

    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
