/**
 * Everything a Cloudflare command knows about one environment before its
 * first request, and every mistake it can find without one.
 *
 * The resource list comes from the installed manifests (`readInstallation()`),
 * and each resource's block from the environment's block of
 * `cloudflare-config.jsonc`, merged over the manifests' Cloudflare defaults by
 * the project's own `readConfig()`. Nothing here talks to Cloudflare, derives
 * a resource name, or edits a file.
 * @module cloudflare/cloudflare-environment
 */

import path from 'node:path';
import UsageError from '../usage-error.js';
import defaultFileSystem from '../file-system.js';
import { readCloudflareConfigFile } from '../cloudflare-config-loader.js';
import { CLOUDFLARE_CONFIG_FILE_NAME } from '../config-file-names.js';
import { readSecretsManifest } from '../read-secrets-manifest.js';
import { resolveEnvironment } from '../environments/resolve-environment.js';
import { resolveCloudflareCredentials } from './cloudflare-credentials.js';
import { BINDING_NAME_RULE, RESERVED_NAMES, isBindingName } from './binding-names.js';
import { PLACEHOLDER_PREFIX, isRecordedName, suggestBucketName, suggestResourceName } from './resource-names.js';
import { isNonEmptyString, isObjectNotNull, isString } from '../vendor/kixx-assert/mod.js';


// A workers.dev subdomain allows no more, and `env create` writes no more.
const MAX_WORKER_NAME_LENGTH = 63;
const WORKER_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

// Cloudflare's limit on a KV namespace title.
const MAX_NAMESPACE_NAME_LENGTH = 512;

// The name rule of Cloudflare's create-database endpoint.
const D1_DATABASE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

// Cloudflare's rule for an R2 bucket name.
const MIN_BUCKET_NAME_LENGTH = 3;
const MAX_BUCKET_NAME_LENGTH = 63;
const BUCKET_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;

const WORKER_NAME_PATH = 'WORKER.name';
const DELETED_CLASSES_PATH = 'WORKER.deletedDurableObjects';

// A Durable Object class is a named export of the Worker's main module.
const CLASS_NAME_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * @typedef {Object} CloudflareKVNamespace
 * @property {string} owner - `kixx` or the plugin that declares it
 * @property {string} config - The block's dotted config path, such as `CONTENT_STORE.kvNamespace`
 * @property {string} bindingName
 * @property {string} namespaceName - The namespace's title on Cloudflare
 * @property {?string} namespaceId - Null when absent or a placeholder
 */

/**
 * @typedef {Object} CloudflareD1Database
 * @property {string} owner - The plugin that declares it
 * @property {string} config - The block's dotted config path, such as `DOCUMENT_STORE`
 * @property {string} bindingName
 * @property {string} databaseName - The database's name on Cloudflare
 * @property {?string} databaseId - Null when absent or a placeholder
 */

/**
 * One bucket: a member of a map of buckets a manifest declares, whether its
 * block comes from the manifest's defaults, the environment, or both.
 * @typedef {Object} CloudflareR2Bucket
 * @property {string} owner - The plugin that declares the map
 * @property {string} config - The bucket's own dotted config path, such as `OBJECT_STORE.buckets.media`
 * @property {string} bucket - Its name in the map, such as `media`
 * @property {string} bindingName
 * @property {string} bucketName - The bucket's name on Cloudflare, which is also its id
 * @property {boolean} shared - Whether it is one bucket for every environment
 */

/**
 * @typedef {Object} CloudflareDurableObject
 * @property {string} owner
 * @property {string} className
 * @property {string} config - The block's dotted config path
 * @property {string} bindingName
 */

/**
 * @typedef {Object} CloudflareEnvironment
 * @property {{ name: string, branch: string, origin: ?string }} environment - From `resolveEnvironment()`
 * @property {string} configFilepath - Absolute path of `cloudflare-config.jsonc`
 * @property {string} configText - The file's text, for an edit that keeps its comments
 * @property {Object} cloudflareConfig - The parsed file
 * @property {import('./cloudflare-credentials.js').CloudflareCredentials} credentials
 * @property {string} workerName
 * @property {CloudflareKVNamespace[]} kvNamespaces - In manifest order
 * @property {Array<{ namespaceId: string, path: string }>} kvNamespaceIdsElsewhere - Every KV namespace id
 *     another environment's block records, with its dotted path in the file
 * @property {CloudflareD1Database[]} d1Databases - In manifest order; empty for a project whose core
 *     declares none
 * @property {Array<{ databaseId: string, path: string }>} d1DatabaseIdsElsewhere - Every D1 database id
 *     another environment's block records, with its dotted path in the file
 * @property {CloudflareR2Bucket[]} r2Buckets - In manifest order, then each map's own; empty for a
 *     project whose core declares none
 * @property {CloudflareDurableObject[]} durableObjects - In manifest order
 * @property {string[]} deletedDurableObjects - The classes this environment's `WORKER.deletedDurableObjects`
 *     names, whose data the next deploy destroys. In the order of the file; empty without the key.
 * @property {{ required: string[], optional: string[], requiredOutsideDevelopment: string[] }} secretsManifest
 */

/**
 * Reads and checks one environment of a Cloudflare project.
 * @param {Object} args
 * @param {string} args.projectDirectory
 * @param {string} args.environment - The environment name, as given to `-e`
 * @param {Object} args.tooling - The project tooling bag (`loadProjectTooling()`)
 * @param {Object} args.config - The merged `.kixx/config.json`
 * @param {Object} args.secrets - The merged `.kixx/secrets.json`
 * @param {Object<string, string>} args.env - The process environment
 * @param {import('../file-system.js').FileSystem} [args.fileSystem]
 * @returns {Promise<Readonly<CloudflareEnvironment>>} Deeply frozen
 * @throws {UsageError} For every mistake found without a request
 */
export async function readCloudflareEnvironment(args) {
    const {
        projectDirectory,
        environment: environmentName,
        tooling,
        config,
        secrets,
        env,
        fileSystem = defaultFileSystem,
    } = args ?? {};

    const environment = resolveEnvironment({ environment: environmentName, config });
    const name = environment.name;

    const configFilepath = path.join(projectDirectory, CLOUDFLARE_CONFIG_FILE_NAME);

    // Checked first: the loader's own message for a missing file is generic.
    if (!await fileSystem.isFile(configFilepath)) {
        throw new UsageError(
            `This project has no ${ CLOUDFLARE_CONFIG_FILE_NAME }, so it wasn't created for Cloudflare. `
            + `To deploy it there, add ${ CLOUDFLARE_CONFIG_FILE_NAME } and cloudflare-server.js by hand, `
            + 'as the kixx-dev Cloudflare guide explains (usage-docs/kixx-dev/cloudflare.md in the Kixx repository).',
        );
    }

    const { text: configText, config: cloudflareConfig } = await readCloudflareConfigFile(projectDirectory, {
        parseJsonc: tooling.tooling.parseJsonc,
        fileSystem,
    });

    const environments = cloudflareConfig.environments;

    if (!isRecord(readOwn(environments, name))) {
        throw new UsageError(
            `${ configFilepath } has no "environments.${ name }" block. Run "kixx-dev env create ${ name }" to add it.`,
        );
    }

    const credentials = resolveCloudflareCredentials({ env, secrets, cloudflareConfig });

    const installation = await tooling.tooling.readInstallation({
        fileSystem: tooling.createProjectFileSystem(projectDirectory),
    });

    const { readConfig } = await tooling.loadConfigReader();
    const merged = readConfig(cloudflareConfig, name, {
        defaults: installation.targets.cloudflare.configDefaults,
    }).env;

    const problem = (dottedPath, rule) => {
        return new UsageError(`environments.${ name }.${ dottedPath } in ${ configFilepath } ${ rule }`);
    };

    const workerName = readWorkerName(merged, problem);

    const kvNamespaces = installation.kvNamespaces.map(({ owner, config: configPath }) => {
        return readKVNamespace({ owner, configPath, merged, problem });
    });

    // A project whose core predates D1 databases resolves none.
    const d1Databases = (installation.d1Databases ?? []).map(({ owner, config: configPath }) => {
        return readD1Database({ owner, configPath, merged, problem });
    });

    // A project whose core predates R2 buckets resolves none.
    const bucketMaps = installation.r2Buckets ?? [];
    const r2Buckets = bucketMaps.flatMap(({ owner, configMap, shared }) => {
        return readR2Buckets({ owner, configMap, shared, merged, appName: readOwn(cloudflareConfig, 'name'), problem });
    });

    const durableObjects = installation.durableObjects.map(({ owner, className, config: configPath }) => {
        const block = readBlock(merged, configPath);

        if (!block) {
            throw problem(configPath, `is missing. Add a block with a "bindingName" for the ${ className } Durable Object.`);
        }

        const bindingName = readBindingName(block, configPath, problem);

        return { owner, className, config: configPath, bindingName };
    });

    const deletedDurableObjects = readDeletedDurableObjects({
        block: environments[name],
        durableObjects,
        problem,
    });

    const secretsManifest = await readSecretsManifest({
        projectDirectory,
        parseSecretsManifest: tooling.tooling.parseSecretsManifest,
        fileSystem,
    });

    checkBindingNames({ kvNamespaces, d1Databases, r2Buckets, durableObjects, secretsManifest, problem });
    checkKVNamespacesUnique(kvNamespaces, problem);
    checkD1DatabasesUnique(d1Databases, problem);
    checkR2BucketsUnique(r2Buckets, problem);
    checkR2OtherEnvironments({ environments, name, bucketMaps, r2Buckets, problem });
    const kvNamespaceIdsElsewhere = checkOtherEnvironments({
        environments,
        name,
        workerName,
        kvNamespaces,
        configFilepath,
        problem,
    });
    const d1DatabaseIdsElsewhere = checkD1OtherEnvironments({
        environments,
        name,
        d1Databases,
        configFilepath,
        problem,
    });

    return deepFreeze({
        environment,
        configFilepath,
        configText,
        cloudflareConfig,
        credentials,
        workerName,
        kvNamespaces,
        kvNamespaceIdsElsewhere,
        d1Databases,
        d1DatabaseIdsElsewhere,
        r2Buckets,
        durableObjects,
        deletedDurableObjects,
        secretsManifest,
    });
}

function readWorkerName(merged, problem) {
    const value = readPath(merged, WORKER_NAME_PATH);

    if (!isNonEmptyString(value) || value.startsWith(PLACEHOLDER_PREFIX)) {
        throw problem(WORKER_NAME_PATH, 'must name the environment\'s Worker. Replace it with the Worker\'s name.');
    }

    if (value.length > MAX_WORKER_NAME_LENGTH || !WORKER_NAME_PATTERN.test(value)) {
        throw problem(
            WORKER_NAME_PATH,
            `is "${ value }". A Worker name is at most ${ MAX_WORKER_NAME_LENGTH } lowercase letters, digits, and `
            + 'hyphens, with no hyphen first or last.',
        );
    }

    return value;
}

// OP16: a KV block must name its namespace. Nothing is derived.
function readKVNamespace({ owner, configPath, merged, problem }) {
    const block = readBlock(merged, configPath);
    const addName = `Add "namespaceName" with the namespace's name on Cloudflare, such as "${ suggestName(merged, configPath) }".`;

    if (!block) {
        throw problem(configPath, `is missing, and the KV namespace it describes needs one. ${ addName }`);
    }

    const namespaceName = readOwn(block, 'namespaceName');

    if (!isNonEmptyString(namespaceName) || namespaceName.startsWith(PLACEHOLDER_PREFIX)) {
        throw problem(`${ configPath }.namespaceName`, `must name the KV namespace. ${ addName }`);
    }

    if (namespaceName.length > MAX_NAMESPACE_NAME_LENGTH) {
        throw problem(
            `${ configPath }.namespaceName`,
            `is ${ namespaceName.length } characters long. Cloudflare allows at most ${ MAX_NAMESPACE_NAME_LENGTH }.`,
        );
    }

    const recordedId = readOwn(block, 'namespaceId');
    let namespaceId = null;

    if (recordedId !== undefined && recordedId !== null) {
        if (!isString(recordedId)) {
            throw problem(`${ configPath }.namespaceId`, 'must be a string: the namespace\'s id on Cloudflare.');
        }

        if (recordedId.trim() !== '' && !recordedId.startsWith(PLACEHOLDER_PREFIX)) {
            namespaceId = recordedId;
        }
    }

    const bindingName = readBindingName(block, configPath, problem);

    return { owner, config: configPath, bindingName, namespaceName, namespaceId };
}

// OP16 applied to D1: a block must name its database. Nothing is derived.
function readD1Database({ owner, configPath, merged, problem }) {
    const block = readBlock(merged, configPath);
    const addName = `Add "databaseName" with the database's name on Cloudflare, such as "${ suggestName(merged, configPath) }".`;

    if (!block) {
        throw problem(configPath, `is missing, and the D1 database it describes needs one. ${ addName }`);
    }

    const databaseName = readOwn(block, 'databaseName');

    if (!isNonEmptyString(databaseName) || databaseName.startsWith(PLACEHOLDER_PREFIX)) {
        throw problem(`${ configPath }.databaseName`, `must name the D1 database. ${ addName }`);
    }

    if (!D1_DATABASE_NAME_PATTERN.test(databaseName)) {
        throw problem(
            `${ configPath }.databaseName`,
            `is "${ databaseName }". A D1 database name is letters, digits, "_", and "-", starting with a letter or `
            + 'a digit.',
        );
    }

    const recordedId = readOwn(block, 'databaseId');
    let databaseId = null;

    if (recordedId !== undefined && recordedId !== null) {
        if (!isString(recordedId)) {
            throw problem(`${ configPath }.databaseId`, 'must be a string: the database\'s id on Cloudflare.');
        }

        if (recordedId.trim() !== '' && !recordedId.startsWith(PLACEHOLDER_PREFIX)) {
            databaseId = recordedId;
        }
    }

    const bindingName = readBindingName(block, configPath, problem);

    return { owner, config: configPath, bindingName, databaseName, databaseId };
}

// Every bucket of one map. The members are the merged config's: the
// manifest's defaults, and any the environment adds. A block must name its
// bucket, as a KV or D1 block names its resource. Nothing is derived.
function readR2Buckets({ owner, configMap, shared, merged, appName, problem }) {
    const map = readPath(merged, configMap);

    if (map === undefined) {
        return [];
    }

    if (!isRecord(map)) {
        throw problem(configMap, 'must be an object with one block for each R2 bucket, keyed by the bucket\'s name in your app.');
    }

    return Object.keys(map).map((bucket) => {
        const configPath = `${ configMap }.${ bucket }`;
        const block = map[bucket];
        const isShared = shared.includes(bucket);
        const example = suggestBucketName({ bucket, isShared, workerName: readPath(merged, WORKER_NAME_PATH), appName });
        const addName = `Add "bucketName" with the bucket's name on Cloudflare, such as "${ example }".`;

        if (!isRecord(block)) {
            throw problem(configPath, `must be an object with a "bindingName" and a "bucketName". ${ addName }`);
        }

        const bucketName = readOwn(block, 'bucketName');

        if (!isRecordedName(bucketName)) {
            throw problem(`${ configPath }.bucketName`, `must name the R2 bucket. ${ addName }`);
        }

        if (
            bucketName.length < MIN_BUCKET_NAME_LENGTH
            || bucketName.length > MAX_BUCKET_NAME_LENGTH
            || !BUCKET_NAME_PATTERN.test(bucketName)
        ) {
            throw problem(
                `${ configPath }.bucketName`,
                `is "${ bucketName }". An R2 bucket name is ${ MIN_BUCKET_NAME_LENGTH } to ${ MAX_BUCKET_NAME_LENGTH } `
                + 'lowercase letters, digits, and hyphens, with no hyphen first or last.',
            );
        }

        const bindingName = readBindingName(block, configPath, problem);

        return { owner, config: configPath, bucket, bindingName, bucketName, shared: isShared };
    });
}

// Only for the message: an example, never used as a name here. It is the
// name `kixx-dev add` and `kixx-dev env create` write for the same block.
// Read from the environment's own block, never from a manifest's defaults: only
// the operator may say that a class's data is destroyed, for each environment.
function readDeletedDurableObjects({ block, durableObjects, problem }) {
    const classNames = readPath(block, DELETED_CLASSES_PATH);

    if (classNames === undefined) {
        return [];
    }

    if (!Array.isArray(classNames) || !classNames.every((className) => isString(className) && CLASS_NAME_PATTERN.test(className))) {
        throw problem(DELETED_CLASSES_PATH, 'must be a list of Durable Object class names, such as [ "JobQueueStore" ].');
    }

    classNames.forEach((className, index) => {
        if (classNames.indexOf(className) !== index) {
            throw problem(DELETED_CLASSES_PATH, `names "${ className }" twice. Name each class once.`);
        }

        const declared = durableObjects.find((durableObject) => durableObject.className === className);

        if (declared) {
            throw problem(
                DELETED_CLASSES_PATH,
                `names "${ className }", which ${ declared.owner === 'kixx' ? 'Kixx itself' : `the ${ declared.owner } plugin` } `
                + 'still declares. '
                + (declared.owner === 'kixx'
                    ? 'Take the name out of the list.'
                    : `To keep the class, take the name out of the list. To delete it and its data, remove the plugin first, with "kixx-dev remove ${ declared.owner }".`),
            );
        }
    });

    return [ ...classNames ];
}

function suggestName(merged, configPath) {
    return suggestResourceName({ workerName: readPath(merged, WORKER_NAME_PATH), configPath });
}

function readBindingName(block, configPath, problem) {
    const bindingName = readOwn(block, 'bindingName');
    const dottedPath = `${ configPath }.bindingName`;

    if (!isNonEmptyString(bindingName)) {
        throw problem(dottedPath, 'is missing. Add the name the Worker binds it as.');
    }

    if (!isBindingName(bindingName)) {
        throw problem(dottedPath, `is "${ bindingName }". A binding name is ${ BINDING_NAME_RULE }.`);
    }

    if (RESERVED_NAMES.includes(bindingName)) {
        throw problem(dottedPath, `is "${ bindingName }", which kixx-dev binds itself. Choose another name.`);
    }

    return bindingName;
}

// A secret is a binding too, so its name can't be another binding's.
function checkBindingNames({ kvNamespaces, d1Databases, r2Buckets, durableObjects, secretsManifest, problem }) {
    const owners = new Map();

    const claim = (bindingName, configPath) => {
        if (owners.has(bindingName)) {
            const other = owners.get(bindingName);
            const otherText = other.configPath
                ? `${ other.configPath }.bindingName`
                : 'a secret declared in example.env.secrets';

            throw problem(
                `${ configPath }.bindingName`,
                `is "${ bindingName }", which ${ otherText } also binds. Each binding needs its own name.`,
            );
        }

        owners.set(bindingName, { configPath });
    };

    const secretNames = [
        ...secretsManifest.required,
        ...secretsManifest.optional,
        ...secretsManifest.requiredOutsideDevelopment,
    ];

    for (const secretName of secretNames) {
        owners.set(secretName, { configPath: null });
    }

    for (const { bindingName, config: configPath } of [ ...kvNamespaces, ...d1Databases, ...r2Buckets, ...durableObjects ]) {
        claim(bindingName, configPath);
    }
}

function checkKVNamespacesUnique(kvNamespaces, problem) {
    for (const [ index, namespace ] of kvNamespaces.entries()) {
        for (const earlier of kvNamespaces.slice(0, index)) {
            if (earlier.namespaceName === namespace.namespaceName) {
                throw problem(
                    `${ namespace.config }.namespaceName`,
                    `is "${ namespace.namespaceName }", which ${ earlier.config }.namespaceName also names. `
                    + 'Each KV namespace needs its own name.',
                );
            }

            if (namespace.namespaceId !== null && earlier.namespaceId === namespace.namespaceId) {
                throw problem(
                    `${ namespace.config }.namespaceId`,
                    `is "${ namespace.namespaceId }", which ${ earlier.config }.namespaceId also records. `
                    + 'Each KV namespace needs its own id.',
                );
            }
        }
    }
}

function checkD1DatabasesUnique(d1Databases, problem) {
    for (const [ index, database ] of d1Databases.entries()) {
        for (const earlier of d1Databases.slice(0, index)) {
            if (earlier.databaseName === database.databaseName) {
                throw problem(
                    `${ database.config }.databaseName`,
                    `is "${ database.databaseName }", which ${ earlier.config }.databaseName also names. `
                    + 'Each D1 database needs its own name.',
                );
            }

            if (database.databaseId !== null && earlier.databaseId === database.databaseId) {
                throw problem(
                    `${ database.config }.databaseId`,
                    `is "${ database.databaseId }", which ${ earlier.config }.databaseId also records. `
                    + 'Each D1 database needs its own id.',
                );
            }
        }
    }
}

function checkR2BucketsUnique(r2Buckets, problem) {
    for (const [ index, bucket ] of r2Buckets.entries()) {
        const earlier = r2Buckets.slice(0, index).find(({ bucketName }) => bucketName === bucket.bucketName);

        if (earlier) {
            throw problem(
                `${ bucket.config }.bucketName`,
                `is "${ bucket.bucketName }", which ${ earlier.config }.bucketName also names. `
                + 'Each R2 bucket needs its own name.',
            );
        }
    }
}

// Each environment has its own buckets, but for one the manifest marks
// shared, which every environment must record under one name. Provisioning
// finds a bucket by its name alone, so the name is all there is to compare.
function checkR2OtherEnvironments({ environments, name, bucketMaps, r2Buckets, problem }) {
    const ownBuckets = r2Buckets.filter(({ shared }) => !shared);

    for (const otherName of Object.keys(environments)) {
        if (otherName === name) {
            continue;
        }

        for (const { configMap } of bucketMaps) {
            const otherMap = readBlock(environments[otherName], configMap) ?? {};

            for (const otherBucket of Object.keys(otherMap)) {
                const otherBucketName = readOwn(otherMap[otherBucket], 'bucketName');
                const bucket = ownBuckets.find(({ bucketName }) => bucketName === otherBucketName);

                if (bucket) {
                    throw problem(
                        `${ bucket.config }.bucketName`,
                        `is "${ bucket.bucketName }", which environments.${ otherName }.${ configMap }.${ otherBucket }.bucketName `
                        + 'also names. Each environment needs its own R2 bucket: give this one its own name.',
                    );
                }

                const shared = r2Buckets.find(({ config, shared: isShared }) => isShared && config === `${ configMap }.${ otherBucket }`);

                if (shared && isRecordedName(otherBucketName) && otherBucketName !== shared.bucketName) {
                    throw problem(
                        `${ shared.config }.bucketName`,
                        `is "${ shared.bucketName }", but environments.${ otherName }.${ shared.config }.bucketName `
                        + `is "${ otherBucketName }". This R2 bucket is one bucket for every environment: give both the `
                        + 'same name.',
                    );
                }
            }
        }
    }
}

// Each environment has its own databases, as it has its own KV namespaces:
// the same checks as checkOtherEnvironments(). Returns the ids the other
// environments record, so provisioning adopts none of them.
function checkD1OtherEnvironments({ environments, name, d1Databases, configFilepath, problem }) {
    const idsElsewhere = [];

    for (const otherName of Object.keys(environments)) {
        const otherBlock = environments[otherName];

        if (otherName === name || !isRecord(otherBlock)) {
            continue;
        }

        for (const { config: otherConfig } of d1Databases) {
            const otherPath = `environments.${ otherName }.${ otherConfig }`;
            const otherDatabaseName = readPath(otherBlock, `${ otherConfig }.databaseName`);
            const otherDatabaseId = readRecordedId(otherBlock, `${ otherConfig }.databaseId`);

            if (otherDatabaseId !== null) {
                idsElsewhere.push({ databaseId: otherDatabaseId, path: `${ otherPath }.databaseId` });
            }

            for (const database of d1Databases) {
                if (otherDatabaseName === database.databaseName) {
                    throw problem(
                        `${ database.config }.databaseName`,
                        `is "${ database.databaseName }", which ${ otherPath }.databaseName also names. `
                        + 'Each environment needs its own D1 database: give this one its own name.',
                    );
                }

                if (database.databaseId !== null && otherDatabaseId === database.databaseId) {
                    throw problem(
                        `${ database.config }.databaseId`,
                        `is "${ database.databaseId }", which ${ otherPath }.databaseId `
                        + `in ${ configFilepath } also records. Each environment needs its own D1 database: put back the `
                        + '"replace-with-" placeholder, and provisioning finds or creates one by name.',
                    );
                }
            }
        }
    }

    return idsElsewhere;
}

// CF-1: each environment has its own Worker and its own stores, so a block
// copied from another environment is refused. A shared name is refused like
// a shared id: provisioning adopts a namespace by its name. Returns the ids
// the other environments record, so no step adopts one of them either.
function checkOtherEnvironments({ environments, name, workerName, kvNamespaces, configFilepath, problem }) {
    const idsElsewhere = [];

    for (const otherName of Object.keys(environments)) {
        const otherBlock = environments[otherName];

        if (otherName === name || !isRecord(otherBlock)) {
            continue;
        }

        if (readPath(otherBlock, WORKER_NAME_PATH) === workerName) {
            throw problem(
                WORKER_NAME_PATH,
                `is "${ workerName }", which environments.${ otherName }.${ WORKER_NAME_PATH } also names. `
                + 'Each environment needs its own Worker.',
            );
        }

        // Every block of the other environment, not only the one at the same
        // path: a namespace is shared whichever store it backs there.
        for (const { config: otherConfig } of kvNamespaces) {
            const otherPath = `environments.${ otherName }.${ otherConfig }`;
            const otherNamespaceName = readPath(otherBlock, `${ otherConfig }.namespaceName`);
            const otherNamespaceId = readRecordedId(otherBlock, `${ otherConfig }.namespaceId`);

            if (otherNamespaceId !== null) {
                idsElsewhere.push({ namespaceId: otherNamespaceId, path: `${ otherPath }.namespaceId` });
            }

            for (const namespace of kvNamespaces) {
                if (otherNamespaceName === namespace.namespaceName) {
                    throw problem(
                        `${ namespace.config }.namespaceName`,
                        `is "${ namespace.namespaceName }", which ${ otherPath }.namespaceName also names. `
                        + 'Each environment needs its own KV namespace: give this one its own name.',
                    );
                }

                if (namespace.namespaceId !== null && otherNamespaceId === namespace.namespaceId) {
                    throw problem(
                        `${ namespace.config }.namespaceId`,
                        `is "${ namespace.namespaceId }", which ${ otherPath }.namespaceId `
                        + `in ${ configFilepath } also records. Each environment needs its own KV namespace: put back the `
                        + '"replace-with-" placeholder, and provisioning finds or creates one by name.',
                    );
                }
            }
        }
    }

    return idsElsewhere;
}

// A recorded id, or null for none, a placeholder, or anything not a string.
function readRecordedId(block, dottedPath) {
    const value = readPath(block, dottedPath);

    return isString(value) && value.trim() !== '' && !value.startsWith(PLACEHOLDER_PREFIX) ? value : null;
}

function readBlock(source, dottedPath) {
    const value = readPath(source, dottedPath);
    return isRecord(value) ? value : null;
}

function readPath(source, dottedPath) {
    let current = source;

    for (const key of dottedPath.split('.')) {
        current = readOwn(current, key);
    }

    return current;
}

function readOwn(value, key) {
    return isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

// Not kixx-assert's isPlainObject(): it is false for an object with an own
// "constructor" key, and "constructor" may name an environment.
function isRecord(value) {
    if (!isObjectNotNull(value) || Array.isArray(value)) {
        return false;
    }

    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function deepFreeze(value) {
    if (isObjectNotNull(value) && !Object.isFrozen(value)) {
        for (const entry of Object.values(value)) {
            deepFreeze(entry);
        }
        Object.freeze(value);
    }

    return value;
}
