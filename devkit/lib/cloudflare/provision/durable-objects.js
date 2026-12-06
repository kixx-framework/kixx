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

    // PC7: only the namespaces of this Worker's own classes.
    const present = new Set(namespaces
        .filter((namespace) => namespace.script === workerName)
        .map((namespace) => namespace.class));

    return durableObjects.map(({ owner, className, config, bindingName }) => ({
        owner,
        className,
        config,
        bindingName,
        status: present.has(className) ? 'present' : 'pending',
    }));
}
