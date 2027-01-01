/**
 * The Durable Object step of provisioning: a report, never a write (OP2).
 * A class the Worker already has is `present`; any other is `pending`, and
 * the first deploy creates it. The binding names were checked by
 * `readCloudflareEnvironment()`.
 * @module cloudflare/provision/durable-objects
 */

/**
 * @param {Object} args
 * @param {import('../cloudflare-environment.js').CloudflareDurableObject[]} args.durableObjects
 * @param {Array<{ class: string, script: string }>} args.namespaces - Every Durable Object namespace in the account
 * @param {string} args.workerName
 * @returns {Array<{ owner: string, className: string, config: string, bindingName: string, status: 'present'|'pending' }>}
 *     In declaration order
 */
export function reportDurableObjects(args) {
    const { durableObjects, namespaces, workerName } = args;

    const present = listPresentClasses(namespaces, workerName);

    return durableObjects.map(({ owner, className, config, bindingName }) => ({
        owner,
        className,
        config,
        bindingName,
        status: present.has(className) ? 'present' : 'pending',
    }));
}

/**
 * What an upload does to each class the environment marks deleted.
 * @param {Object} args
 * @param {string[]} args.deletedDurableObjects - Class names
 * @param {Array<{ class: string, script: string }>} args.namespaces - Every Durable Object namespace in the account
 * @param {string} args.workerName
 * @returns {Array<{ className: string, status: 'pending'|'absent' }>} `pending` for a class the upload will delete,
 *     `absent` for one the Worker doesn't have; in the given order
 */
export function reportDeletedDurableObjects(args) {
    const { deletedDurableObjects, namespaces, workerName } = args;
    const present = listPresentClasses(namespaces, workerName);

    return deletedDurableObjects.map((className) => ({
        className,
        status: present.has(className) ? 'pending' : 'absent',
    }));
}

// Only the namespaces of this Worker's own classes.
function listPresentClasses(namespaces, workerName) {
    return new Set(namespaces
        .filter((namespace) => namespace.script === workerName)
        .map((namespace) => namespace.class));
}
