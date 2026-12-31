/**
 * The declarative Durable Object `exports` map of a Worker upload: every
 * class the installed manifests declare, then every class the environment
 * marks deleted. Cloudflare creates a namespace for a class it hasn't seen,
 * and destroys the namespace of a deleted one with everything in it. It
 * accepts a deleted class it doesn't have. A rename isn't supported.
 * @module cloudflare/durable-object-exports
 */

/**
 * @param {import('./cloudflare-environment.js').CloudflareDurableObject[]} durableObjects
 * @param {string[]} [deletedClassNames] - The environment's `deletedDurableObjects`
 * @returns {Object<string, { type: 'durable-object', storage: 'sqlite' }|{ type: 'durable-object', state: 'deleted' }>}
 *     Class name to its declaration: the declared classes, then the deleted ones, each in the given order
 */
export function buildDurableObjectExports(durableObjects, deletedClassNames = []) {
    return Object.fromEntries([
        ...durableObjects.map(({ className }) => [ className, { type: 'durable-object', storage: 'sqlite' } ]),
        ...deletedClassNames.map((className) => [ className, { type: 'durable-object', state: 'deleted' } ]),
    ]);
}
