/**
 * A stateful fake of one Cloudflare account behind the method names of
 * `lib/cloudflare/cloudflare-api-client.js`, for `cloudflare provision` and
 * `secrets` tests. It reads its own writes, so a test can prove a second run
 * creates nothing.
 *
 * Where Cloudflare's docs are silent, it takes a stated guess, which the
 * operator's run against a real account confirms:
 *
 * - A missing script is a 404 for its deployments, secrets, and workers.dev
 *   state; `getLatestScriptVersionId()` resolves null for it, as the client
 *   does for a 404.
 * - An account with no workers.dev subdomain reads as none (null).
 * - A secret write makes one version and deploys it at 100%. Pass
 *   `secretWritesDeploy: false` to model a write that only makes a version.
 * - A KV namespace title already in use is a 400.
 * - Attaching a custom domain adds an AAAA record at the hostname.
 *
 * It never returns a secret's value: a script's secrets are names, recorded
 * calls hold `[secret]` in place of each text, and `wasSecretTextSent()`
 * answers whether a value was sent without exposing any.
 *
 * `failures` maps a method name to an error thrown on every call, or to
 * `{ error, once: true }` thrown on the next call only.
 */

import CloudflareApiError from '../../lib/cloudflare/cloudflare-api-error.js';


const DEFAULT_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const SECRET_PLACEHOLDER = '[secret]';

/**
 * @param {Object} [options]
 * @param {string} [options.accountId]
 * @param {?string} [options.accountSubdomain] - The account's workers.dev subdomain; null for none
 * @param {Array<{ id: string, title: string }>} [options.kvNamespaces]
 * @param {Object<string, Object>} [options.scripts] - Name to `{ versions, deployments, secrets, workersDev }`:
 *     version ids newest first, deployments newest first as `{ id, versions: [ { version_id, percentage } ] }`,
 *     secret names, and whether workers.dev is on. A script with no versions models one with no code.
 *     The secret names are the Worker's, where Cloudflare lists the newest version's (seen 2026-12-08); a
 *     test of a Worker whose newest version isn't served must not rely on them.
 * @param {Array<Object>} [options.zones] - `{ id, name, status, account: { id } }`; `account` defaults to this one
 * @param {Array<Object>} [options.dnsRecords] - `{ id, zoneId, name, type }`
 * @param {Array<Object>} [options.domains] - `{ id, hostname, service, zone_id, zone_name }`
 * @param {Array<Object>} [options.durableObjectNamespaces] - `{ id, class, name, script, use_sqlite }`
 * @param {boolean} [options.secretWritesDeploy=true]
 * @param {Object<string, Error|{ error: Error, once: boolean }>} [options.failures]
 * @returns {Object} The fake client, with `state`, `calls`, `callsTo()`, `failures`, and `wasSecretTextSent()`
 */
export default function createFakeCloudflareAccount(options) {
    const {
        accountId = DEFAULT_ACCOUNT_ID,
        accountSubdomain = 'acme',
        kvNamespaces = [],
        scripts = {},
        zones = [],
        dnsRecords = [],
        domains = [],
        durableObjectNamespaces = [],
        secretWritesDeploy = true,
        failures = {},
    } = options ?? {};

    let counter = 0;
    const nextId = (prefix) => {
        counter += 1;
        return `${ prefix }${ counter.toString(16).padStart(32 - prefix.length, '0') }`;
    };

    const state = {
        accountId,
        accountSubdomain,
        secretWritesDeploy,
        kvNamespaces: kvNamespaces.map((namespace) => ({ ...namespace })),
        scripts: new Map(Object.entries(scripts).map(([ name, script ]) => [ name, makeScript(script) ])),
        zones: zones.map((zone) => ({ account: { id: accountId }, status: 'active', ...zone })),
        dnsRecords: dnsRecords.map((record) => ({ ...record })),
        domains: domains.map((domain) => ({ ...domain })),
        durableObjectNamespaces: durableObjectNamespaces.map((namespace) => ({ ...namespace })),
    };

    // Kept in this closure only, so no test can read a value back.
    const sentSecretTexts = [];
    const calls = [];

    function requireScript(name, method) {
        const script = state.scripts.get(name);

        if (!script) {
            throw notFound(method, `workers/scripts/${ name }`);
        }

        return script;
    }

    function addVersion(script, { deploy }) {
        const versionId = nextId('v');
        script.versions.unshift(versionId);

        if (deploy) {
            script.deployments.unshift({ id: nextId('d'), versions: [ { version_id: versionId, percentage: 100 } ] });
        }

        return versionId;
    }

    const methods = {
        async verifyToken() {
            return { status: 'valid', detail: 'active', errors: [] };
        },

        async listKVNamespaces() {
            return state.kvNamespaces.map(({ id, title }) => ({ id, title }));
        },

        async createKVNamespace(title) {
            if (state.kvNamespaces.some((namespace) => namespace.title === title)) {
                throw new CloudflareApiError('API error "a namespace with this account ID and title already exists"', {
                    status: 400,
                    errors: [ { code: 10014, message: 'a namespace with this account ID and title already exists' } ],
                    method: 'POST',
                    url: accountUrl('storage/kv/namespaces'),
                });
            }

            const namespace = { id: nextId('kv'), title };
            state.kvNamespaces.push(namespace);

            return { ...namespace };
        },

        async getAccountSubdomain() {
            return state.accountSubdomain || null;
        },

        async getLatestScriptVersionId(name) {
            return state.scripts.get(name)?.versions[0] ?? null;
        },

        async listScriptDeployments(name) {
            return structuredClone(requireScript(name, 'GET').deployments);
        },

        async listScriptSecretNames(name) {
            return Array.from(requireScript(name, 'GET').secrets).sort();
        },

        async patchScriptSecrets(name, secrets) {
            const script = requireScript(name, 'PATCH');
            const names = Object.keys(secrets);

            for (const secretName of names) {
                script.secrets.add(secretName);
                sentSecretTexts.push(secrets[secretName]);
            }

            addVersion(script, { deploy: state.secretWritesDeploy });

            return names.sort();
        },

        async uploadScript(name, { metadata, modules }) {
            if (!state.scripts.has(name)) {
                state.scripts.set(name, makeScript({}));
            }

            const script = state.scripts.get(name);
            const bindings = Array.isArray(metadata?.bindings) ? metadata.bindings : [];
            const secretBindings = bindings.filter((binding) => binding.type === 'secret_text');

            for (const binding of secretBindings) {
                sentSecretTexts.push(binding.text);
            }

            // An upload's bindings replace the script's.
            script.secrets = new Set(secretBindings.map((binding) => binding.name));
            script.uploads.push({
                metadata: withoutSecretTexts(metadata),
                modules: modules.map(({ name: moduleName, content, contentType }) => ({ name: moduleName, content, contentType })),
            });

            addVersion(script, { deploy: true });

            return { id: name };
        },

        async getScriptSubdomain(name) {
            return { enabled: requireScript(name, 'GET').workersDev, previews_enabled: false };
        },

        async enableScriptSubdomain(name) {
            const script = requireScript(name, 'POST');
            script.workersDev = true;

            return { enabled: true, previews_enabled: false };
        },

        async listDurableObjectNamespaces() {
            return state.durableObjectNamespaces.map((namespace) => ({ ...namespace }));
        },

        async findZones(name) {
            return state.zones
                .filter((zone) => zone.name === name && zone.account?.id === state.accountId)
                .map((zone) => structuredClone(zone));
        },

        async listDnsRecords(zoneId, hostname) {
            return state.dnsRecords
                .filter((record) => record.zoneId === zoneId && record.name === hostname)
                .map(({ id, name, type }) => ({ id, name, type }));
        },

        async listWorkerDomains({ hostname }) {
            return state.domains.filter((domain) => domain.hostname === hostname).map((domain) => ({ ...domain }));
        },

        async attachWorkerDomain({ hostname, service, zoneId }) {
            const zone = state.zones.find(({ id }) => id === zoneId);
            const domain = { id: nextId('dom'), hostname, service, zone_id: zoneId, zone_name: zone?.name ?? null };

            state.domains.push(domain);
            state.dnsRecords.push({ id: nextId('dns'), zoneId, name: hostname, type: 'AAAA' });

            return { ...domain };
        },
    };

    function accountUrl(pathname) {
        return `https://api.cloudflare.com/client/v4/accounts/${ state.accountId }/${ pathname }`;
    }

    function notFound(method, pathname) {
        return new CloudflareApiError(`Unexpected HTTP status 404 from ${ method } ${ accountUrl(pathname) }`, {
            status: 404,
            errors: [ { code: 10007, message: 'This Worker does not exist on your account.' } ],
            method,
            url: accountUrl(pathname),
        });
    }

    const account = {
        state,
        calls,
        failures,

        callsTo(method) {
            return calls.filter((call) => call.method === method);
        },

        /**
         * Whether any secret text sent so far satisfies the predicate.
         * @param {function(string): boolean} predicate
         * @returns {boolean}
         */
        wasSecretTextSent(predicate) {
            return sentSecretTexts.some((text) => predicate(text));
        },
    };

    for (const [ method, implementation ] of Object.entries(methods)) {
        account[method] = async (...args) => {
            calls.push({ method, args: recordArgs(method, args) });

            const failure = account.failures[method];

            if (failure) {
                if (failure instanceof Error) {
                    throw failure;
                }

                if (failure.once) {
                    delete account.failures[method];
                }

                throw failure.error;
            }

            return await implementation(...args);
        };
    }

    return account;
}

function makeScript({ versions = [], deployments = [], secrets = [], workersDev = false }) {
    return {
        versions: [ ...versions ],
        deployments: structuredClone(deployments),
        secrets: new Set(secrets),
        workersDev,
        uploads: [],
    };
}

function recordArgs(method, args) {
    if (method === 'patchScriptSecrets') {
        const [ name, secrets ] = args;
        return [ name, Object.fromEntries(Object.keys(secrets ?? {}).map((key) => [ key, SECRET_PLACEHOLDER ])) ];
    }

    if (method === 'uploadScript') {
        const [ name, upload ] = args;
        return [ name, { ...upload, metadata: withoutSecretTexts(upload?.metadata) } ];
    }

    return structuredClone(args);
}

function withoutSecretTexts(metadata) {
    if (!metadata) {
        return metadata;
    }

    const bindings = Array.isArray(metadata.bindings) ? metadata.bindings : [];

    return {
        ...metadata,
        bindings: bindings.map((binding) => {
            return binding.type === 'secret_text' ? { ...binding, text: SECRET_PLACEHOLDER } : { ...binding };
        }),
    };
}
