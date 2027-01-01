/**
 * The declarative Durable Object `exports` map of a Worker upload: every
 * class the installed manifests declare, then every class to delete.
 * Cloudflare creates a namespace for a class it hasn't seen, and destroys the
 * namespace of a deleted one with everything in it. A rename isn't supported.
 * @module cloudflare/durable-object-exports
 */

/**
 * @param {import('./cloudflare-environment.js').CloudflareDurableObject[]} durableObjects
 * @param {string[]} [deletedClassNames] - Classes to delete. Pass only classes the Worker has
 * @returns {Object<string, { type: 'durable-object', storage: 'sqlite' }|{ type: 'durable-object', state: 'deleted' }>}
 *     Class name to its declaration: the declared classes, then the deleted ones, each in the given order
 */
export function buildDurableObjectExports(durableObjects, deletedClassNames = []) {
    return Object.fromEntries([
        ...durableObjects.map(({ className }) => [ className, { type: 'durable-object', storage: 'sqlite' } ]),
        ...deletedClassNames.map((className) => [ className, { type: 'durable-object', state: 'deleted' } ]),
    ]);
}
