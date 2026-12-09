/**
 * The declarative Durable Object `exports` map of a Worker upload: every
 * class the installed manifests declare, and nothing else. Cloudflare
 * creates a namespace for a class it hasn't seen. A rename or a removal
 * needs more than this map says, and isn't supported yet.
 * @module cloudflare/durable-object-exports
 */

/**
 * @param {import('./cloudflare-environment.js').CloudflareDurableObject[]} durableObjects
 * @returns {Object<string, { type: 'durable-object', storage: 'sqlite' }>} Class name to its declaration,
 *     in declaration order
 */
export function buildDurableObjectExports(durableObjects) {
    return Object.fromEntries(durableObjects.map(({ className }) => {
        return [ className, { type: 'durable-object', storage: 'sqlite' } ];
    }));
}
