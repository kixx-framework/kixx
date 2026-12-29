/**
 * The rule every name bound into a Worker follows: a KV, D1, R2, or Durable
 * Object binding, or a secret (a secret is a binding too).
 * @module cloudflare/binding-names
 */

/**
 * Binding names the deploy sets itself. `ENVIRONMENT` is the environment's
 * name, `BRANCH` is its git branch, and `BUILD_ID` names the build.
 * @type {ReadonlyArray<string>}
 */
export const RESERVED_NAMES = Object.freeze([ 'BUILD_ID', 'ENVIRONMENT', 'BRANCH' ]);

/**
 * A letter or underscore, then letters, digits, or underscores.
 * @type {RegExp}
 */
export const BINDING_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The rule, in words, for messages. */
export const BINDING_NAME_RULE = 'a letter or underscore followed by letters, digits, or underscores';

/**
 * @param {*} name
 * @returns {boolean} Whether the name follows the pattern; reserved names do
 */
export function isBindingName(name) {
    return typeof name === 'string' && BINDING_NAME_PATTERN.test(name);
}
