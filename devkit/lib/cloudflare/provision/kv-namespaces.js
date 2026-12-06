/**
 * The KV namespace step of provisioning: decide, before any write, whether
 * each declared namespace is verified, adopted, or created (PC5); create the
 * ones to create; and list the ids to record in `cloudflare-config.jsonc`.
 *
 * Names are never derived: each block records its own (OP16), and
 * `readCloudflareEnvironment()` has refused a block without one.
 * @module cloudflare/provision/kv-namespaces
 */

import UsageError from '../../usage-error.js';


/**
 * @typedef {Object} KVNamespaceDecision
 * @property {string} owner
 * @property {string} config - The block's dotted config path
 * @property {string} bindingName
 * @property {string} namespaceName
 * @property {?string} namespaceId - Null until a namespace planned as `created` is created
 * @property {'verified'|'adopted'|'created'} action
 */

/**
 * Decides each namespace from one listing of the account's namespaces. A
 * recorded id must name a namespace with the recorded title. With no id, a
 * namespace with the title is adopted, else one will be created. A namespace
 * another environment records is never adopted: each environment has its own.
 * @param {Object} args
 * @param {import('../cloudflare-environment.js').CloudflareKVNamespace[]} args.kvNamespaces
 * @param {Array<{ id: string, title: string }>} args.existing - Every namespace in the account
 * @param {Array<{ namespaceId: string, path: string }>} [args.recordedElsewhere] - The ids the other
 *     environments record (`kvNamespaceIdsElsewhere`)
 * @param {string} args.environment - The environment's name, for messages
 * @param {string} args.configFilepath - For messages
 * @returns {KVNamespaceDecision[]} In declaration order
 * @throws {UsageError} When a recorded id is not in the account, or names a namespace with another title, or
 *     the namespace to adopt is another environment's
 */
export function decideKVNamespaces(args) {
    const { kvNamespaces, existing, recordedElsewhere = [], environment, configFilepath } = args;

    const byId = new Map(existing.map((namespace) => [ namespace.id, namespace ]));
    const byTitle = new Map(existing.map((namespace) => [ namespace.title, namespace ]));

    return kvNamespaces.map((namespace) => {
        const { owner, config, bindingName, namespaceName, namespaceId } = namespace;
        const decision = { owner, config, bindingName, namespaceName };
        const idPath = `environments.${ environment }.${ config }.namespaceId`;
        const fix = 'Replace it with the id of the namespace named there, or put back the "replace-with-" placeholder, '
            + 'and provisioning finds or creates the namespace by its name.';

        if (namespaceId !== null) {
            const found = byId.get(namespaceId);

            if (!found) {
                throw new UsageError(
                    `${ idPath } in ${ configFilepath } is "${ namespaceId }", which is not a KV namespace in this `
                    + `Cloudflare account. ${ fix }`,
                );
            }

            if (found.title !== namespaceName) {
                throw new UsageError(
                    `${ idPath } in ${ configFilepath } is the id of the KV namespace "${ found.title }", but `
                    + `${ config }.namespaceName is "${ namespaceName }". ${ fix }`,
                );
            }

            return { ...decision, namespaceId, action: 'verified' };
        }

        const adopted = byTitle.get(namespaceName);

        if (adopted) {
            const elsewhere = recordedElsewhere.find((other) => other.namespaceId === adopted.id);

            if (elsewhere) {
                throw new UsageError(
                    `environments.${ environment }.${ config }.namespaceName in ${ configFilepath } is `
                    + `"${ namespaceName }", the name of the KV namespace ${ elsewhere.path } records. Each environment `
                    + 'needs its own KV namespace: give this one its own name, and provisioning finds or creates it.',
                );
            }

            return { ...decision, namespaceId: adopted.id, action: 'adopted' };
        }

        return { ...decision, namespaceId: null, action: 'created' };
    });
}

/**
 * Creates each namespace planned as `created`, in declaration order.
 * @param {Object} args
 * @param {Object} args.client - The Cloudflare client
 * @param {KVNamespaceDecision[]} args.decisions
 * @returns {Promise<KVNamespaceDecision[]>} The decisions, each created one with its new id
 */
export async function createKVNamespaces(args) {
    const { client, decisions } = args;
    const results = [];

    for (const decision of decisions) {
        if (decision.action === 'created') {
            // One at a time, in order: a failure leaves the earlier ones
            // created, and a re-run adopts them by title.
            // eslint-disable-next-line no-await-in-loop
            const created = await client.createKVNamespace(decision.namespaceName);
            results.push({ ...decision, namespaceId: created.id });
        } else {
            results.push(decision);
        }
    }

    return results;
}

/**
 * The ids to record: every namespace that was not already recorded.
 * @param {Object} args
 * @param {KVNamespaceDecision[]} args.decisions
 * @param {string} args.environment
 * @param {string} [args.standInId] - Used in place of every id, to plan the edit before any write
 * @returns {import('./cloudflare-config-edit.js').ConfigChange[]}
 */
export function listKVNamespaceIdChanges(args) {
    const { decisions, environment, standInId } = args;

    return decisions
        .filter(({ action }) => action !== 'verified')
        .map(({ config, namespaceId }) => ({
            path: [ 'environments', environment, ...config.split('.'), 'namespaceId' ],
            value: standInId ?? namespaceId,
            hint: standInId ? 'replace-with-namespace-id' : undefined,
        }));
}
