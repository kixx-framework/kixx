/**
 * The text `kixx-dev cloudflare provision` prints: every item with what was
 * done to it, the files changed, the next steps, and the notes.
 * @module cloudflare/provision/render-provision-result
 */

import formatTable from '../../format-table.js';
import { wrapText } from '../../text-wrap.js';


const PENDING_DURABLE_OBJECT = 'created when the code is first deployed';

/**
 * @param {Object} result - What `provisionEnvironment()` resolved. It holds no token, key, hash, or secret value, and this adds none.
 * @returns {string} Text for a terminal, ending in a newline
 */
export function renderProvisionResult(result) {
    const { environment, accountId, files, nextSteps, warnings } = result;

    const blocks = [
        wrapText(`The "${ environment }" environment on Cloudflare account ${ accountId }:`),
        // Names and addresses are made to be copied: never wrapped.
        formatTable([ [ 'Item', 'Name', 'Action' ], ...listItems(result) ]).trimEnd(),
    ];

    if (files.length > 0) {
        blocks.push([ 'Files:', ...files.map(({ path, action }) => `  ${ action.padEnd(7) }  ${ path }`) ].join('\n'));
    } else {
        blocks.push('No file changed.');
    }

    if (nextSteps.length > 0) {
        blocks.push('Next:');

        for (const step of nextSteps) {
            // An instruction, then its commands, each kept on one line so it
            // can be copied.
            const [ instruction, ...commands ] = step.split('\n');
            blocks.push([ wrapText(instruction), ...commands ].join('\n'));
        }
    }

    for (const warning of warnings) {
        blocks.push(wrapText(`Note: ${ warning }`));
    }

    return `${ blocks.join('\n\n') }\n`;
}

function listItems(result) {
    const { worker, kvNamespaces, d1Databases = [], r2Buckets = [], durableObjects, secrets, workersDev, customDomain, origin, environment } = result;

    const rows = [ [ 'Worker', worker.name, worker.action ] ];

    for (const namespace of kvNamespaces) {
        rows.push([ `KV namespace ${ namespace.bindingName }`, namespace.namespaceName, namespace.action ]);
    }

    for (const database of d1Databases) {
        rows.push([ `D1 database ${ database.bindingName }`, database.databaseName, database.action ]);
    }

    for (const bucket of r2Buckets) {
        rows.push([
            `R2 bucket ${ bucket.bindingName }`,
            bucket.bucketName,
            `${ bucket.action }${ bucket.shared ? ', shared by every environment' : '' }`,
        ]);
    }

    for (const durableObject of durableObjects) {
        rows.push([
            `Durable Object ${ durableObject.bindingName }`,
            durableObject.className,
            durableObject.status === 'present' ? 'verified' : PENDING_DURABLE_OBJECT,
        ]);
    }

    rows.push([ 'Secret', 'DEPLOY_KEY_HASH', describeDeployKeyHash(secrets) ]);

    for (const { name, source } of secrets.set) {
        rows.push([ 'Secret', name, `set, from ${ source === 'prompt' ? 'the prompt' : `.env.${ environment }.secrets` }` ]);
    }

    rows.push([ 'workers.dev', workersDev.url, workersDev.action ]);

    if (customDomain) {
        rows.push([ 'Custom domain', customDomain.hostname, customDomain.action ]);
    }

    rows.push([ 'Site origin', origin.value, origin.action === 'recorded' ? 'recorded' : 'verified' ]);

    return rows;
}

function describeDeployKeyHash(secrets) {
    if (secrets.deployKeyHash !== 'set') {
        return 'verified';
    }

    switch (secrets.deployKeySource) {
        case 'environment-variable':
            return 'set, from the key in KIXX_DEPLOY_KEY';
        case 'secrets-file':
            return 'set, from the key in .kixx/secrets.json';
        default:
            return 'set, from a new key saved in .kixx/secrets.json';
    }
}
