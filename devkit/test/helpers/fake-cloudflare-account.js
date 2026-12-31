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
 * - A D1 database name already in use is a 400 with error code 7502. Both
 *   the status and the code are guesses (the docs name neither), unverified
 *   until the operator's run.
 * - A missing R2 bucket is a 404 with error code 10006, and creating a name
 *   already in use is a 409 with error code 10073. R2's list of error codes
 *   gives both pairs (developers.cloudflare.com/r2/api/error-codes/, read
 *   2026-12-29), but the pages of the two REST endpoints name no error, so
 *   that these endpoints answer with them is unconfirmed. The fake checks no
 *   name's format: provisioning refuses a bad one before any request.
 * - Attaching a custom domain adds an AAAA record at the hostname.
 * - A script upload makes one version and deploys it at 100%. Its bindings
 *   replace the script's: a secret that no `secret_text` or `inherit` binding
 *   names is gone afterwards (seen 2026-12-08 with `"bindings": []`).
 * - An `inherit` binding takes the binding of that name from the newest
 *   version, whatever its type. One that names nothing there is dropped, or,
 *   with `bindingsInherit: 'strict'`, refuses the upload with error 10057.
 * - An upload whose `main_module` names no module part is refused with error
 *   10021.
 * - An upload with an `exports` map creates a SQLite Durable Object namespace
 *   for each class the script has none for, named `<script>_<class>`, and is
 *   refused with error 100402 when the script has a namespace whose class the
 *   map leaves out. An entry with `state: 'deleted'` removes the script's
 *   namespace for that class, and is accepted when there is none. An upload
 *   with no `exports` map touches no namespace.
 * - A refused upload changes nothing, and doesn't create the script.
 * - A version read (`getScriptVersion()`) answers `resources.bindings` with
 *   the `text` of each `plain_text` binding and no `text` for a secret, and
 *   `script_runtime.compatibility_date`. A secret write's version keeps the
 *   bindings of the version before it.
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
 * @param {Array<{ uuid: string, name: string }>} [options.d1Databases]
 * @param {string[]} [options.r2Buckets] - Bucket names
 * @param {Object<string, Object>} [options.scripts] - Name to `{ versions, deployments, secrets, workersDev }`:
 *     versions newest first, deployments newest first as `{ id, versions: [ { version_id, percentage } ] }`,
 *     secret names, and whether workers.dev is on. A version is its id, or a record
 *     `{ id, bindings, exports, annotations, compatibilityDate, mainModule }` for a test that reads what a
 *     version binds. A script with no versions models one with no code. In `state`, a script's `versions`
 *     stays the list of ids, and `versionRecords` maps each id to its record.
 *     The secret names are the Worker's, where Cloudflare lists the newest version's (seen 2026-12-08). For a
 *     Worker whose newest version isn't served (a rollback), they are the newest version's, and an upload's
 *     `inherit` bindings resolve against them; the fake keeps no secret names for an older version.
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
        d1Databases = [],
        r2Buckets = [],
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
        d1Databases: d1Databases.map((database) => ({ ...database })),
        r2Buckets: [ ...r2Buckets ],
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

    // A version made without an upload binds what the newest one does.
    function addVersion(script, { deploy, record }) {
        const versionId = nextId('v');
        const previous = script.versionRecords.get(script.versions[0]);

        script.versionRecords.set(versionId, {
            ...(record ?? structuredClone(previous) ?? makeVersionRecord({})),
            id: versionId,
        });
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

        async listD1Databases() {
            return state.d1Databases.map(({ uuid, name }) => ({ id: uuid, name }));
        },

        async createD1Database(name) {
            if (state.d1Databases.some((database) => database.name === name)) {
                // Unverified: the real status and code are not documented.
                throw new CloudflareApiError('API error "A database with that name already exists."', {
                    status: 400,
                    errors: [ { code: 7502, message: 'A database with that name already exists.' } ],
                    method: 'POST',
                    url: accountUrl('d1/database'),
                });
            }

            const database = { uuid: nextId('d1'), name };
            state.d1Databases.push(database);

            return { id: database.uuid, name };
        },

        async getR2Bucket(name) {
            // The client reads a 404 (code 10006) as null.
            return state.r2Buckets.includes(name) ? { name } : null;
        },

        async createR2Bucket(name) {
            if (state.r2Buckets.includes(name)) {
                // Unconfirmed for this endpoint: see the header.
                throw new CloudflareApiError('API error "Bucket name already exists."', {
                    status: 409,
                    errors: [ { code: 10073, message: 'Bucket name already exists.' } ],
                    method: 'POST',
                    url: accountUrl('r2/buckets'),
                });
            }

            state.r2Buckets.push(name);

            return { name };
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

        async getScriptVersion(name, versionId) {
            const script = requireScript(name, 'GET');
            const record = script.versionRecords.get(versionId);

            if (!record) {
                throw notFound('GET', `workers/scripts/${ name }/versions/${ versionId }`);
            }

            // A version's secrets are the script's when it is the newest.
            const secretNames = versionId === script.versions[0] ? Array.from(script.secrets) : [];
            const bindings = record.bindings.filter((binding) => binding.type !== 'secret_text');

            return {
                id: versionId,
                number: script.versions.length - script.versions.indexOf(versionId),
                metadata: { source: 'api' },
                resources: {
                    bindings: [
                        ...structuredClone(bindings),
                        ...secretNames.sort().map((secretName) => ({ type: 'secret_text', name: secretName })),
                    ],
                    script: { etag: versionId, handlers: [ 'fetch' ] },
                    script_runtime: { compatibility_date: record.compatibilityDate },
                },
            };
        },

        async uploadScript(name, { metadata, modules }, options) {
            const strict = options?.bindingsInherit === 'strict';
            const existing = state.scripts.get(name);
            const previous = existing?.versionRecords.get(existing.versions[0]);
            const previousSecrets = existing ? existing.secrets : new Set();
            const url = accountUrl(`workers/scripts/${ name }`);
            const refuse = (code, message) => {
                return new CloudflareApiError(`API error "${ message }"`, {
                    status: 400,
                    errors: [ { code, message } ],
                    method: 'PUT',
                    url,
                });
            };

            if (!modules.some((module) => module.name === metadata?.main_module)) {
                throw refuse(10021, `Uncaught Error: no such module "${ metadata?.main_module }"`);
            }

            const sent = Array.isArray(metadata?.bindings) ? metadata.bindings : [];
            const bindings = [];
            const secrets = new Set();
            const texts = [];

            for (const binding of sent) {
                if (binding.type === 'secret_text') {
                    secrets.add(binding.name);
                    texts.push(binding.text);
                } else if (binding.type !== 'inherit') {
                    bindings.push(structuredClone(binding));
                } else if (previousSecrets.has(binding.name)) {
                    secrets.add(binding.name);
                } else if (previous?.bindings.some((entry) => entry.name === binding.name)) {
                    bindings.push(structuredClone(previous.bindings.find((entry) => entry.name === binding.name)));
                } else if (strict) {
                    throw refuse(10057, `binding ${ binding.name } cannot be inherited: it is not on the latest version`);
                }
            }

            const hasExports = metadata?.exports !== undefined && metadata?.exports !== null;
            const exportedClasses = hasExports
                ? Object.keys(metadata.exports).filter((key) => metadata.exports[key]?.type === 'durable-object')
                : [];

            if (hasExports) {
                const orphan = state.durableObjectNamespaces.find((namespace) => {
                    return namespace.script === name && !exportedClasses.includes(namespace.class);
                });

                if (orphan) {
                    throw refuse(100402, `exports reconciliation failed: class ${ orphan.class } has a namespace and is not exported`);
                }
            }

            // Every check has passed: from here the upload is applied.
            sentSecretTexts.push(...texts);

            if (!existing) {
                state.scripts.set(name, makeScript({}));
            }

            const script = state.scripts.get(name);

            state.durableObjectNamespaces = state.durableObjectNamespaces.filter((namespace) => {
                return namespace.script !== name || metadata.exports?.[namespace.class]?.state !== 'deleted';
            });

            for (const className of exportedClasses) {
                if (metadata.exports[className].state === 'deleted') {
                    continue;
                }

                const has = state.durableObjectNamespaces.some((namespace) => {
                    return namespace.script === name && namespace.class === className;
                });

                if (!has) {
                    state.durableObjectNamespaces.push({
                        id: nextId('do'),
                        class: className,
                        name: `${ name }_${ className }`,
                        script: name,
                        use_sqlite: true,
                    });
                }
            }

            script.secrets = secrets;
            script.uploads.push({
                metadata: withoutSecretTexts(metadata),
                modules: modules.map(({ name: moduleName, content, contentType }) => ({ name: moduleName, content, contentType })),
                bindingsInherit: options?.bindingsInherit ?? null,
            });

            addVersion(script, {
                deploy: true,
                record: makeVersionRecord({
                    bindings,
                    exports: hasExports ? structuredClone(metadata.exports) : null,
                    annotations: structuredClone(metadata.annotations ?? {}),
                    compatibilityDate: metadata.compatibility_date ?? null,
                    mainModule: metadata.main_module,
                }),
            });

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
    const records = versions.map((version) => {
        return makeVersionRecord(typeof version === 'string' ? { id: version } : version);
    });

    return {
        versions: records.map(({ id }) => id),
        versionRecords: new Map(records.map((record) => [ record.id, record ])),
        deployments: structuredClone(deployments),
        secrets: new Set(secrets),
        workersDev,
        uploads: [],
    };
}

// What a version binds, less its secrets, which the script holds by name.
function makeVersionRecord({ id = null, bindings = [], exports = null, annotations = {}, compatibilityDate = null, mainModule = null }) {
    return {
        id,
        bindings: structuredClone(bindings).filter((binding) => binding.type !== 'secret_text'),
        exports: structuredClone(exports),
        annotations: structuredClone(annotations),
        compatibilityDate,
        mainModule,
    };
}

function recordArgs(method, args) {
    if (method === 'patchScriptSecrets') {
        const [ name, secrets ] = args;
        return [ name, Object.fromEntries(Object.keys(secrets ?? {}).map((key) => [ key, SECRET_PLACEHOLDER ])) ];
    }

    if (method === 'uploadScript') {
        const [ name, upload, ...rest ] = args;
        return [ name, { ...upload, metadata: withoutSecretTexts(upload?.metadata) }, ...structuredClone(rest) ];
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
