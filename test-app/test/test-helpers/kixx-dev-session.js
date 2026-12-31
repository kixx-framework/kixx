// What the tests that run the real `kixx-dev` against Cloudflare share:
// the run's credentials and names, steps that run in order, a `kixx-dev`
// run and how to read it, the values that must never be printed, and the
// clean-up of what a run made. It is not a test file: the runner collects
// only `*.test.js`.
//
// The API token, a deploy key, and a secret value are secrets. The token
// reaches `kixx-dev` in its environment only. None is printed or put in an
// error: every error and every reported line passes through redact(). The
// account id isn't a secret, but it isn't printed either.

import { assert, assertEqual, assertFalsy, isNonEmptyString } from 'kixx-assert';
import { startLongRun } from './long-run.js';


export const TOKEN_VARIABLE = 'INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN';
export const ACCOUNT_VARIABLE = 'INTEGRATION_TESTS_CLOUDFLARE_ACCOUNT_ID';

// Every Worker, namespace, database, and bucket a run makes for itself starts
// with this, so what a killed run left can be found and deleted by hand.
export const THROWAWAY_WORKER_PREFIX = 'kixx-test-app-it-';

// The media bucket every environment of the test app shares, a run's
// throwaway one and the deployed test app among them. A run may create it,
// and nothing ever deletes it: media is permanent.
export const SHARED_MEDIA_BUCKET_NAME = 'kixx-test-app-media';

const DEFAULT_TIMEOUT_MS = 4500;
const LONG_RUN_TIMEOUT_MS = 120000;

const ACCOUNT_ID_PATTERN = /^[0-9a-f]{32}$/;
const RUN_ID_PATTERN = /^[a-z0-9]{6,20}$/;


/**
 * A run id of lowercase letters and digits, and short: an environment's
 * name is `it-<run id>`, at most 32 characters, and its Worker
 * `kixx-test-app-it-<run id>`, at most 63.
 *
 * @returns {string}
 */
export function createRunId() {
    return `${ Date.now().toString(36) }${ Math.random().toString(36).slice(2, 6) }`.replace(/[^a-z0-9]/g, '');
}

/**
 * The names of everything a run makes on Cloudflare for itself, and may
 * delete. The media bucket is not among them: see SHARED_MEDIA_BUCKET_NAME.
 *
 * @param {string} runId - From createRunId().
 * @returns {{ environment: string, worker: string, namespaceTitles: string[], databaseName: string, bucketNames: string[] }}
 */
export function nameRunResources(runId) {
    assert(isNonEmptyString(runId) && RUN_ID_PATTERN.test(runId), 'nameRunResources: runId must be 6 to 20 lowercase letters and digits');

    const environment = `it-${ runId }`;
    const worker = `kixx-test-app-${ environment }`;

    return Object.freeze({
        environment,
        worker,
        namespaceTitles: Object.freeze([ `${ worker }-content-store`, `${ worker }-key-value-store` ]),
        databaseName: `${ worker }-document-store`,
        bucketNames: Object.freeze([ `${ worker }-files` ]),
    });
}

/** A value for a secret that nothing else holds, to look for in output. */
export function createSentinel() {
    return `sentinel-secret-value-${ crypto.randomUUID() }`;
}

/**
 * The run's credentials, from the suite's variables. The message names the
 * variables and shows no value.
 *
 * @param {Object} env
 * @returns {{ apiToken: string, accountId: string }}
 * @throws {AssertionError} When one is missing or malformed.
 */
export function readCloudflareCredentials(env) {
    const apiToken = env[TOKEN_VARIABLE]?.trim();
    const accountId = env[ACCOUNT_VARIABLE]?.trim();

    assert(
        Boolean(apiToken) && Boolean(accountId),
        `This test needs ${ TOKEN_VARIABLE } and ${ ACCOUNT_VARIABLE }. See "Environment Variables" in test-app/README.md.`,
    );
    assert(ACCOUNT_ID_PATTERN.test(accountId), `${ ACCOUNT_VARIABLE } must be 32 lowercase hex characters`);
    assert(!/\s/.test(apiToken), `${ TOKEN_VARIABLE } must hold no whitespace`);

    return { apiToken, accountId };
}

/**
 * The environment `kixx-dev` runs in: the one given, without the suite's
 * variables, without a deploy key or Cloudflare settings of the developer's,
 * and with the run's credentials under the names `kixx-dev` reads. It gets
 * no `KIXX_DEPLOY_KEY`: the key is in the project's `.kixx/secrets.json`.
 *
 * @param {Object} env - This process's environment.
 * @param {{ apiToken: string, accountId: string }} credentials
 * @param {Object<string, string>} [variables] - More to set, such as git's.
 * @returns {Object<string, string>}
 */
export function createKixxDevEnvironment(env, credentials, variables = {}) {
    const inherited = Object.entries(env).filter(([ name ]) => {
        return !name.startsWith('INTEGRATION_TESTS_')
            && !name.startsWith('CLOUDFLARE_')
            && name !== 'KIXX_DEPLOY_KEY';
    });

    return {
        ...Object.fromEntries(inherited),
        ...variables,
        CLOUDFLARE_API_TOKEN: credentials.apiToken,
        CLOUDFLARE_ACCOUNT_ID: credentials.accountId,
    };
}

/** The data of a run that succeeded. */
export function dataOf(run) {
    assertEqual(0, run.exitCode, 'the exit code');
    assertEqual(true, run.envelope?.ok, 'the envelope\'s "ok"');
    assert(run.envelope.data, 'the envelope has no data');

    return run.envelope.data;
}

/** The envelope of a run that was refused. */
export function refusalOf(run, exitCode, errorCode) {
    assertEqual(exitCode, run.exitCode, 'the exit code');
    assertEqual(false, run.envelope?.ok, 'the envelope\'s "ok"');
    assertEqual(errorCode, run.envelope.error?.code, 'the envelope\'s error code');
    assertEqual(exitCode, run.envelope.error?.exitCode, 'the envelope\'s exit code');

    return run.envelope;
}

/**
 * One test file's `kixx-dev` runs and steps.
 *
 * @param {Object} options
 * @param {string} options.title - Starts every line the session reports.
 * @param {string} options.runId - Shown as `<run id>` in reported lines.
 * @param {string} options.runtimeName - Such as `Node.js 24.1.0`, for reported lines.
 * @param {{ command: string, args: string[] }} options.runtime - From getRuntimeCommand().
 * @param {string} options.kixxDevFile - Absolute path of devkit/kixx-dev.js.
 * @param {Function} options.runCommand - runCommand() of run-command.js.
 * @param {Function} options.spawn - `spawn` from `node:child_process`, for a long run.
 * @param {function(number, string): void} options.kill - `process.kill`, for a long run.
 * @param {function(string): void} options.report - Writes one line to the run's output.
 * @param {function(): number} [options.now]
 * @returns {Object} The session: see the methods below.
 */
export function createKixxDevSession(options) {
    const {
        title,
        runId,
        runtimeName,
        runtime,
        kixxDevFile,
        runCommand,
        spawn,
        kill,
        report,
        now = () => Date.now(),
    } = options ?? {};

    assert(isNonEmptyString(title), 'createKixxDevSession: title must be a non-empty string');
    assert(isNonEmptyString(runId), 'createKixxDevSession: runId must be a non-empty string');
    assert(isNonEmptyString(runtimeName), 'createKixxDevSession: runtimeName must be a non-empty string');
    assert(isNonEmptyString(runtime?.command) && Array.isArray(runtime.args), 'createKixxDevSession: runtime must be a runtime command');
    assert(isNonEmptyString(kixxDevFile), 'createKixxDevSession: kixxDevFile must be a non-empty string');
    assert(typeof runCommand === 'function', 'createKixxDevSession: runCommand must be a function');
    assert(typeof report === 'function', 'createKixxDevSession: report must be a function');

    // What kixx-dev must never print, by what each is.
    const secrets = new Map();

    // What this file's output never shows: the secrets, and values such as
    // the account id, which kixx-dev does print.
    const hidden = [];

    // Long runs that have not been read yet. stopLongRuns() kills them.
    const longRuns = new Set();

    let projectDirectory = null;
    let childEnvironment = null;

    let lastRun = null;
    let failedStep = null;

    function redact(text) {
        return hidden.reduce((redacted, value) => redacted.replaceAll(value, '[hidden]'), String(text));
    }

    function say(line) {
        report(redact(`[${ title }] ${ line }`));
    }

    function show(args) {
        return `kixx-dev ${ args.join(' ') }`.replaceAll(runId, '<run id>');
    }

    function commandLine(args) {
        assert(projectDirectory !== null, 'the session has no project yet: call useProject() first');

        return [ ...runtime.args, kixxDevFile, ...args, '--json', projectDirectory ];
    }

    function record(args, result) {
        let envelope = null;

        try {
            envelope = JSON.parse(result.stdout);
        } catch {
            // Not the one JSON object: describeRun() shows what it wrote.
        }

        lastRun = { args, envelope, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };

        return lastRun;
    }

    function describeRun({ args, exitCode, stdout, stderr }) {
        return redact([
            `kixx-dev ${ args.join(' ') }`,
            `exit code: ${ exitCode }`,
            `stdout: ${ stdout.trim() || '(nothing)' }`,
            `stderr: ${ stderr.trim() || '(nothing)' }`,
        ].join('\n'));
    }

    // The error of a failed step, with the step's last run: its exit code,
    // its envelope, and what it printed, with every hidden value taken out.
    // Never its environment. The new error has no cause, so the runner can't
    // print the original's message as it was.
    function describeFailure(error, run) {
        const lines = [ redact(error.message) ];

        if (run) {
            lines.push('', 'The step\'s last kixx-dev run:', describeRun(run));
        }

        const described = new Error(lines.join('\n'));

        described.name = error.name;

        return described;
    }

    return {
        redact,

        /** Writes a line to the run's output, with the title and every hidden value taken out. */
        say,

        /**
         * Names a secret: kixx-dev must never print it, and no error or
         * reported line shows it.
         * @param {string} what - What it is, for a message: "the deploy key".
         * @param {string} value
         */
        hideSecret(what, value) {
            assert(isNonEmptyString(what), 'hideSecret: what must be a non-empty string');
            // The message must not show the value.
            assert(isNonEmptyString(value), 'hideSecret: the value must be a non-empty string');

            secrets.set(what, value);
            hidden.push(value);
        },

        /** Names a value that isn't a secret but that this file's output never shows. */
        hideValue(value) {
            assert(isNonEmptyString(value), 'hideValue: the value must be a non-empty string');

            hidden.push(value);
        },

        /**
         * @param {string} directory - The project every run is given.
         * @param {Object<string, string>} env - The whole environment of every run.
         */
        useProject(directory, env) {
            assert(isNonEmptyString(directory), 'useProject: directory must be a non-empty string');

            projectDirectory = directory;
            childEnvironment = env;
        },

        /** The step that failed, or null. */
        failedStep: () => failedStep,

        /**
         * A step, as a test of its own. One that fails stops the ones after
         * it, which could only fail for the same reason, and its error shows
         * the step's last `kixx-dev` run.
         * @param {Function} it - The block's `it`.
         * @param {string} name
         * @param {Function} fn
         */
        step(it, name, fn) {
            it(name, async () => {
                assert(failedStep === null, `Not run: it needs what the step "${ failedStep }" left, and that step failed`);

                lastRun = null;

                try {
                    await fn();
                } catch (error) {
                    failedStep = name;

                    throw describeFailure(error, lastRun);
                }
            });
        },

        /**
         * Runs `kixx-dev <args> --json <project>` to its end, and reports
         * how long it took.
         * @param {string[]} args
         * @param {Object} [runOptions]
         * @param {string} [runOptions.input] - What it reads on stdin.
         * @param {number} [runOptions.timeout=4500]
         * @returns {Promise<{ args: string[], envelope: Object|null, exitCode: number, stdout: string, stderr: string }>}
         */
        async kixxDev(args, runOptions = {}) {
            const { input, timeout = DEFAULT_TIMEOUT_MS } = runOptions;
            const started = now();

            let result = null;
            let failure = null;

            try {
                result = await runCommand({
                    command: runtime.command,
                    args: commandLine(args),
                    cwd: projectDirectory,
                    env: childEnvironment,
                    input,
                    timeout,
                });
            } catch (error) {
                failure = error;
            }

            const milliseconds = now() - started;

            // A run that was killed at its timeout: what it wrote says how
            // far it got. The error is a new one with no cause, because the
            // runner prints a cause with its `stdout` and `stderr` as they
            // are.
            if (failure) {
                say(`on ${ runtimeName }: ${ show(args) } did not finish in ${ milliseconds } ms`);

                throw new Error(redact([
                    failure.message,
                    `stdout: ${ failure.stdout?.trim() || '(nothing)' }`,
                    `stderr: ${ failure.stderr?.trim() || '(nothing)' }`,
                ].join('\n')));
            }

            say(`on ${ runtimeName }: ${ show(args) } exited ${ result.exitCode } in ${ milliseconds } ms`);

            return record(args, result);
        },

        /**
         * Starts `kixx-dev <args> --json <project>` and returns at once, for
         * a run that may outlast a test. `settled(ms)` waits for it;
         * `finish()` reads it once it has ended, as kixxDev() resolves a
         * run, and throws when it has not ended or was killed at its limit.
         * @param {string[]} args
         * @param {Object} [runOptions]
         * @param {number} [runOptions.timeoutMs=120000]
         * @returns {{ settled: function(number): Promise<boolean>, finish: function(): Object }}
         */
        startRun(args, runOptions = {}) {
            const { timeoutMs = LONG_RUN_TIMEOUT_MS } = runOptions;

            const run = startLongRun({
                spawn,
                kill,
                command: runtime.command,
                args: commandLine(args),
                cwd: projectDirectory,
                env: childEnvironment,
                timeoutMs,
            });

            longRuns.add(run);

            return {
                settled: (milliseconds) => run.settled(milliseconds),

                finish() {
                    const outcome = run.outcome();

                    assert(outcome !== null, `${ show(args) } is still running`);

                    longRuns.delete(run);

                    if (outcome.exitCode === null) {
                        say(`on ${ runtimeName }: ${ show(args) } did not finish in ${ outcome.milliseconds } ms`);

                        throw new Error(redact([
                            outcome.startFailure
                                ? `kixx-dev could not be started (${ outcome.startFailure })`
                                : `kixx-dev was ended by ${ outcome.signal }${ outcome.timedOut ? `, at its limit of ${ timeoutMs } ms` : '' }`,
                            `stdout: ${ outcome.stdout.trim() || '(nothing)' }`,
                            `stderr: ${ outcome.stderr.trim() || '(nothing)' }`,
                        ].join('\n')));
                    }

                    say(`on ${ runtimeName }: ${ show(args) } exited ${ outcome.exitCode } in ${ outcome.milliseconds } ms`);

                    return record(args, outcome);
                },
            };
        },

        /** Kills every long run that was started and never read. Call it in an `after`. */
        async stopLongRuns() {
            const running = [ ...longRuns ];

            longRuns.clear();

            await Promise.all(running.map((run) => run.stop()));

            return running.length;
        },

        /** Says which secret showed up in a run's output, never the secret. */
        assertShowsNothingHidden(run) {
            for (const [ what, value ] of secrets) {
                assertFalsy(run.stdout.includes(value), `kixx-dev wrote ${ what } to stdout`);
                assertFalsy(run.stderr.includes(value), `kixx-dev wrote ${ what } to stderr`);
            }
        },
    };
}

/**
 * Deletes, through the API, what a run made: its custom domain, its Worker,
 * its two KV namespaces, its D1 database, and its R2 bucket. Each is found by
 * the run's own names, so a run that failed half way is cleaned up too.
 *
 * It refuses a name that isn't a throwaway run's, before it deletes anything,
 * and the shared media bucket's name outright. Give it the names
 * nameRunResources() made, never those provision reported: the shared bucket
 * is among them.
 *
 * @param {Object} options
 * @param {Object} options.api - From createCloudflareApi().
 * @param {string} options.worker - The run's Worker.
 * @param {string[]} options.namespaceTitles - The run's two namespaces.
 * @param {string[]} options.databaseNames - The run's D1 databases.
 * @param {string[]} options.bucketNames - The run's R2 buckets. They must be empty: Cloudflare refuses to delete one that holds an object.
 * @param {string|null} [options.hostname] - The run's custom domain, if it attached one.
 * @returns {Promise<string[]>} What could not be deleted, each with why. Empty when all is gone. Pass each through redact().
 * @throws {AssertionError} When a name is not a throwaway run's. Nothing is deleted then.
 */
export async function deleteRunResources({ api, worker, namespaceTitles, databaseNames, bucketNames, hostname = null }) {
    assert(Array.isArray(bucketNames), 'deleteRunResources: bucketNames must be an array');

    // First and on its own, so it holds whatever the Worker, and no change to
    // the rules after it can let this name through.
    assert(
        !bucketNames.includes(SHARED_MEDIA_BUCKET_NAME),
        `deleteRunResources: ${ SHARED_MEDIA_BUCKET_NAME } is shared by every environment and is never deleted`,
    );

    assert(
        isNonEmptyString(worker) && worker.startsWith(THROWAWAY_WORKER_PREFIX) && worker.length > THROWAWAY_WORKER_PREFIX.length,
        `deleteRunResources: the Worker's name must start with ${ THROWAWAY_WORKER_PREFIX }`,
    );
    assert(
        Array.isArray(namespaceTitles) && namespaceTitles.length > 0 && namespaceTitles.every((title) => isNonEmptyString(title) && title.startsWith(`${ worker }-`)),
        'deleteRunResources: every namespace title must start with the Worker\'s name',
    );
    assert(
        Array.isArray(databaseNames) && databaseNames.every((name) => isNonEmptyString(name) && name.startsWith(`${ worker }-`)),
        'deleteRunResources: every database name must start with the Worker\'s name',
    );
    assert(
        bucketNames.every((name) => isNonEmptyString(name) && name.startsWith(`${ worker }-`)),
        'deleteRunResources: every bucket name must start with the Worker\'s name',
    );
    assert(hostname === null || isNonEmptyString(hostname), 'deleteRunResources: hostname must be a non-empty string or null');

    const leftBehind = [];

    const attempt = async (what, fn) => {
        try {
            await fn();
        } catch (error) {
            leftBehind.push(`${ what } (${ error.message })`);
        }
    };

    if (hostname) {
        await attempt(`the custom domain ${ hostname }`, async () => {
            for (const domain of await api.listWorkerDomains(hostname)) {
                if (domain.service === worker) {
                    // eslint-disable-next-line no-await-in-loop
                    await api.deleteWorkerDomain(domain.id);
                }
            }
        });
    }

    await attempt(`the Worker ${ worker }`, () => api.deleteWorker(worker));

    await attempt(`the KV namespaces ${ namespaceTitles.join(' and ') }`, async () => {
        for (const namespace of await api.findKvNamespacesByTitle(namespaceTitles)) {
            // eslint-disable-next-line no-await-in-loop
            await api.deleteKvNamespace(namespace.id);
        }
    });

    if (databaseNames.length > 0) {
        await attempt(`the D1 databases ${ databaseNames.join(' and ') }`, async () => {
            for (const database of await api.findD1DatabasesByName(databaseNames)) {
                // eslint-disable-next-line no-await-in-loop
                await api.deleteD1Database(database.id);
            }
        });
    }

    // After the Worker, which binds them.
    for (const name of bucketNames) {
        // eslint-disable-next-line no-await-in-loop
        await attempt(`the R2 bucket ${ name }`, () => api.deleteR2Bucket(name));
    }

    return leftBehind;
}
