/**
 * The rule every name bound into a Worker follows: a KV or Durable Object
 * binding, or a secret (a secret is a binding too).
 * @module cloudflare/binding-names
 */

/**
 * Binding names the deploy tool owns. `ENVIRONMENT` comes from
 * `--environment`; `BUILD_ID` is generated per upload.
 * @type {ReadonlyArray<string>}
 */
export const RESERVED_NAMES = Object.freeze([ 'BUILD_ID', 'ENVIRONMENT' ]);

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
