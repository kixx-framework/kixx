/**
 * The logic of clear-cloudflare.js: empties the integration suite's
 * Cloudflare target, so the operator can provision and deploy it again from
 * nothing.
 *
 * It deletes the `kixx-test-app` Worker, whose Durable Object namespaces go
 * with it, and every key of the two KV namespaces the test app's
 * cloudflare-config.jsonc records for `production`. The namespaces and their
 * ids stay, so the config needs no change. It touches nothing else: no other
 * Worker, no namespace it did not read from that block, and no namespace
 * whose title on Cloudflare is not the recorded one.
 *
 * Every check and every read comes before the first delete. It refuses
 * without `--yes`.
 *
 * Everything that touches the machine comes from the caller: the
 * environment, the config's text, the Cloudflare client, and the output. The
 * unit suite hands it a client that records calls and sends nothing.
 *
 * The API token is a secret. It goes to the client and nowhere else, and
 * every line this module prints passes through a filter that would blank it.
 */
import { assert, isFunction, isNonEmptyString, isPlainObject } from '../../kixx/assertions/mod.js';


export const USAGE = 'Usage: node test-app/clear-cloudflare.js --yes';

export const TOKEN_VARIABLE = 'INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN';
export const ACCOUNT_VARIABLE = 'INTEGRATION_TESTS_CLOUDFLARE_ACCOUNT_ID';

export const ENVIRONMENT = 'production';

// The one Worker and the two namespaces this script may touch. A config
// that names anything else is refused.
export const WORKER_NAME = 'kixx-test-app';
export const KEY_VALUE_STORE_NAMESPACE = 'kixx-test-app-key-value-store';
export const CONTENT_STORE_NAMESPACE = 'kixx-test-app-content-store';

const HEX_ID_PATTERN = /^[0-9a-f]{32}$/;

const REDACTED = '[redacted]';


/**
 * @param {Object} options
 * @param {string[]} options.argv - The arguments after the script's name.
 * @param {Object} options.env - This process's environment.
 * @param {function(): Promise<string>} options.readConfig - Resolves the text of test-app/cloudflare-config.jsonc.
 * @param {function(string): *} options.parseJsonc - Core's parser.
 * @param {function({ apiToken: string, accountId: string }): Object} options.createApi - Makes the client of test/test-helpers/cloudflare-api.js.
 * @param {function(string): void} options.print - Writes one line.
 * @returns {Promise<number>} The exit code: 0 when everything named was cleared.
 * @throws {AssertionError} When an option is of the wrong type.
 */
export async function clearTestApp(options) {
    const {
        argv,
        env,
        readConfig,
        parseJsonc,
        createApi,
        print,
    } = options ?? {};

    assert(Array.isArray(argv), 'clearTestApp: argv must be an array');
    assert(isPlainObject(env), 'clearTestApp: env must be a plain object');
    assert(isFunction(readConfig), 'clearTestApp: readConfig must be a function');
    assert(isFunction(parseJsonc), 'clearTestApp: parseJsonc must be a function');
    assert(isFunction(createApi), 'clearTestApp: createApi must be a function');
    assert(isFunction(print), 'clearTestApp: print must be a function');

    // Before anything is read.
    if (argv.includes('--help') || argv.includes('-h')) {
        print(USAGE);
        print(`It deletes the ${ WORKER_NAME } Worker and every key of its two KV namespaces. It needs ${ TOKEN_VARIABLE } in the environment. See test-app/README.md.`);
        return 0;
    }

    const apiToken = env[TOKEN_VARIABLE];

    // No line leaves this function without passing through here.
    function say(text) {
        print(isNonEmptyString(apiToken) ? text.replaceAll(apiToken, REDACTED) : text);
    }

    if (argv.length !== 1 || argv[0] !== '--yes') {
        say(`This deletes the ${ WORKER_NAME } Worker, its Durable Objects, and every key of its two KV namespaces. Nothing was deleted: pass --yes, and nothing else, to go ahead.`);
        say(USAGE);
        return 1;
    }

    if (!isNonEmptyString(apiToken)) {
        say(`Missing in the environment: ${ TOKEN_VARIABLE }. Set it in your shell, then run this again.`);
        return 1;
    }

    // What the config names. Nothing is asked of Cloudflare before it is
    // known to be the test app's.
    let target;

    try {
        target = readTarget(parseJsonc(await readConfig()), env[ACCOUNT_VARIABLE]);
    } catch (error) {
        if (error.code !== 'Refused') {
            throw error;
        }

        say(`${ error.message } Nothing was deleted.`);
        return 1;
    }

    const api = createApi({ apiToken, accountId: target.accountId });

    try {
        // Each id must be the namespace the config says it is.
        for (const { id, title } of target.namespaces) {
            // eslint-disable-next-line no-await-in-loop
            const found = await api.getKvNamespace(id);

            if (found?.title !== title) {
                say(
                    found
                        ? `The KV namespace recorded as "${ title }" has another title on Cloudflare. Nothing was deleted.`
                        : `The account has no KV namespace with the id recorded for "${ title }". Nothing was deleted.`,
                );
                say(`Correct test-app/cloudflare-config.jsonc, or create the namespace again with "kixx-dev cloudflare provision -e ${ ENVIRONMENT }".`);
                return 1;
            }
        }

        // The Worker first, so nothing writes while the keys go.
        const hadWorker = await api.deleteWorker(WORKER_NAME);

        say(hadWorker
            ? `Deleted the ${ WORKER_NAME } Worker and its Durable Objects.`
            : `The ${ WORKER_NAME } Worker was already gone.`);

        for (const { id, title } of target.namespaces) {
            // eslint-disable-next-line no-await-in-loop
            const names = await api.listKvKeys(id);
            // eslint-disable-next-line no-await-in-loop
            const deleted = names.length > 0 ? await api.deleteKvKeys(id, names) : 0;

            say(`Deleted ${ deleted } ${ deleted === 1 ? 'key' : 'keys' } from the ${ title } namespace. The namespace stays.`);
        }
    } catch (error) {
        // The client's errors name a method, a path, and a status.
        say(`Stopped: ${ error.message }`);
        say('What the lines above report is done. Running this again is safe.');
        return 1;
    }

    say('');
    say('To bring the target back, in this order:');
    say(`  1. kixx-dev cloudflare provision -e ${ ENVIRONMENT } test-app/deployed/cloudflare   (with CLOUDFLARE_API_TOKEN and KIXX_DEPLOY_KEY set)`);
    say('  2. node test-app/deploy-cloudflare.js');
    say('Add --force --reason "<why>" to the second only if test-app/deployed/ was removed too.');
    say('Workers KV lists keys from a copy that can lag: a key written in the last minute may have been missed.');

    return 0;
}


// Reads the Worker, the two namespaces, and the account from the config's
// production block, and refuses anything that is not the test app's.
function readTarget(config, accountVariable) {
    const block = config?.environments?.[ENVIRONMENT];

    if (!isPlainObject(block)) {
        throw refuse(`test-app/cloudflare-config.jsonc has no "${ ENVIRONMENT }" environment.`);
    }

    if (block.WORKER?.name !== WORKER_NAME) {
        throw refuse(`test-app/cloudflare-config.jsonc names a Worker other than ${ WORKER_NAME }, and this script deletes only that one.`);
    }

    const namespaces = [
        readNamespace('KEY_VALUE_STORE', block.KEY_VALUE_STORE, KEY_VALUE_STORE_NAMESPACE),
        readNamespace('CONTENT_STORE.kvNamespace', block.CONTENT_STORE?.kvNamespace, CONTENT_STORE_NAMESPACE),
    ];

    if (namespaces[0].id === namespaces[1].id) {
        throw refuse('test-app/cloudflare-config.jsonc records one id for both KV namespaces.');
    }

    const recorded = config.accountId;
    const accountId = isNonEmptyString(accountVariable) ? accountVariable : recorded;

    if (!isNonEmptyString(accountId) || !HEX_ID_PATTERN.test(accountId)) {
        throw refuse(`The account id must be 32 lowercase hex characters. Set ${ ACCOUNT_VARIABLE }, or record "accountId" in test-app/cloudflare-config.jsonc.`);
    }

    // The ids recorded belong to the recorded account.
    if (isNonEmptyString(recorded) && HEX_ID_PATTERN.test(recorded) && recorded !== accountId) {
        throw refuse(`${ ACCOUNT_VARIABLE } names another account than test-app/cloudflare-config.jsonc records.`);
    }

    return { accountId, namespaces };
}

function readNamespace(key, value, title) {
    if (value?.namespaceName !== title) {
        throw refuse(`test-app/cloudflare-config.jsonc names a KV namespace other than ${ title } at ${ key }, and this script clears only that one.`);
    }

    if (!isNonEmptyString(value.namespaceId) || !HEX_ID_PATTERN.test(value.namespaceId)) {
        throw refuse(`test-app/cloudflare-config.jsonc records no id of 32 lowercase hex characters for ${ title }.`);
    }

    return { id: value.namespaceId, title };
}

function refuse(message) {
    const error = new Error(message);

    error.code = 'Refused';

    return error;
}
