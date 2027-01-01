import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import AdminJobsCommand from '../../../commands/admin/jobs.js';
import AdminAPIClient from '../../../lib/admin/admin-api-client.js';
import runCli from '../../../lib/run-cli.js';
import captureOutput from '../../helpers/capture-output.js';
import { withTemporaryDirectory, writeProjectMarker } from '../../helpers/temporary-project.js';


const ORIGIN = 'https://www.example.com';
const JOBS_URL = `${ ORIGIN }/admin-api/v1/jobs`;

// Made up. No output, result, or message may ever hold it.
const DEPLOY_KEY = 'not-a-real-deploy-key-from-the-secrets-file';

const CONFIG = Object.freeze({
    app: { environments: { production: { origin: ORIGIN }, staging: { branch: 'staging' } } },
});

const SECRETS = Object.freeze({
    app: { environments: { production: { deployKey: DEPLOY_KEY } } },
});

const NAME = 'it\'s "$HOME" & co';

// Five jobs, newest first.
const JOBS = [ 5, 4, 3, 2, 1 ].map((n) => ({
    type: 'Job',
    id: `0b9f6f0e-6d0f-4c35-9a53-5b1c1f6f0a0${ n }`,
    attributes: {
        name: n === 3 ? 'other' : NAME,
        payload: { n },
        status: 'failed',
        attempt: 1,
        maxAttempts: 5,
        runAt: `2026-12-31T09:0${ n }:00.000Z`,
        lastError: { name: 'OperationalError', message: 'nope', stack: null, expected: true },
    },
}));

const SCHEDULE = {
    type: 'JobSchedule',
    id: 'send-digest',
    attributes: { cron: '0 9 * * *', nextRunAt: '2027-01-01T09:00:00.000Z', lastEnqueuedAt: null, lastJobId: null },
};

// Stands in for a site with the jobs endpoints. `answer(request)` may give a
// request another answer: a `[ status, detail ]`, or an error to throw.
function makeSite(answer = () => null) {
    const requests = [];

    async function fetchSite(url, { method, headers }) {
        const request = { method, url: new URL(url), authorization: headers.authorization };
        requests.push(request);

        const other = answer(request);

        if (other instanceof Error) {
            throw other;
        }

        const [ status, document ] = other
            ? [ other[0], { errors: [ { status: String(other[0]), code: 'REFUSED', detail: other[1] } ] } ]
            : answerRequest(request);

        return new Response(JSON.stringify(document), { status });
    }

    return { requests, fetch: fetchSite };
}

function answerRequest({ method, url }) {
    const [ id, action ] = url.pathname.replace('/admin-api/v1/jobs', '').split('/').slice(1);

    if (id === undefined) {
        const query = Object.fromEntries(url.searchParams);
        const start = query.cursor ? Number(query.cursor.slice(1)) : 0;
        const end = start + Number(query.limit ?? 50);
        const matching = JOBS.filter(({ attributes }) => {
            return attributes.name === (query.name ?? attributes.name) && attributes.status === (query.status ?? attributes.status);
        });

        return [ 200, { data: matching.slice(start, end), meta: { cursor: end < matching.length ? `c${ end }` : null } } ];
    }

    if (id === 'schedules') {
        return [ 200, { data: [ SCHEDULE ] } ];
    }

    const job = JOBS.find((candidate) => candidate.id === id);

    if (!job) {
        return [ 404, { errors: [ { status: '404', code: 'NOT_FOUND_ERROR', detail: 'not found' } ] } ];
    }

    return method === 'POST' && action === 'retry'
        ? [ 200, { data: { ...job, attributes: { ...job.attributes, status: 'pending', attempt: 0 } } } ]
        : [ 200, { data: job } ];
}

// Runs the command line in a project, with the real runner, command, and
// client, against the site. `fromOutside` runs it beside the project, which it
// then names.
async function run(argv, { site = makeSite(), fromOutside = false } = {}) {
    return await withTemporaryDirectory(async (directory) => {
        const project = await writeProjectMarker(path.join(directory, 'my project'));

        await fsp.mkdir(path.join(project, '.kixx'));
        await fsp.writeFile(path.join(project, '.kixx', 'config.json'), JSON.stringify(CONFIG));
        await fsp.writeFile(path.join(project, '.kixx', 'secrets.json'), JSON.stringify(SECRETS));

        class Command extends AdminJobsCommand {
            constructor(args) {
                super({
                    ...args,
                    env: {},
                    createClient: (options) => new AdminAPIClient({ ...options, fetch: site.fetch, wait: async () => {} }),
                });
            }
        }

        async function runOnce(words) {
            const stdout = captureOutput();
            const stderr = captureOutput();

            const code = await runCli({
                argv: words,
                cwd: fromOutside ? directory : project,
                homeDirectory: path.join(directory, 'home'),
                stdout,
                stderr,
                commands: { 'admin jobs': Command },
                groups: { admin: 'Operations' },
                version: '7.0.0',
                async loadProjectTooling() {
                    throw new Error('the tooling loader was called');
                },
            });

            const result = { code, stdout: stdout.chunks.join(''), stderr: stderr.chunks.join('') };

            assert(!`${ result.stdout }${ result.stderr }`.includes(DEPLOY_KEY), 'the deploy key is in the output');
            return result;
        }

        const first = await runOnce([ 'admin', 'jobs', ...argv, ...(fromOutside ? [ project ] : []) ]);

        return { ...first, requests: site.requests, project, next: await runNextPages(first, runOnce) };
    });
}

// Follows each printed "Next:" command to the last page.
async function runNextPages(page, runOnce) {
    const pages = [];
    let line = page.stdout.match(/^Next: kixx-dev (.+)$/m)?.[1];

    while (line) {
        const result = await runOnce(splitShellWords(line));
        pages.push(result);
        line = result.stdout.match(/^Next: kixx-dev (.+)$/m)?.[1];
    }

    return pages;
}

// Splits a line as a POSIX shell does, for single quotes, `\'`, and plain words.
function splitShellWords(line) {
    return [ ...line.matchAll(/(?:'[^']*'|\\.|[^\s'\\])+/g) ].map(([ word ]) => {
        return word.replace(/'([^']*)'|\\(.)/g, (_match, quoted, escaped) => quoted ?? escaped);
    });
}

function idsIn(text) {
    return [ ...text.matchAll(/0b9f6f0e-6d0f-4c35-9a53-5b1c1f6f0a0(\d)/g) ].map(([ , n ]) => n).join(',');
}


describe('admin jobs', ({ describe }) => {

    describe('listing (CLI-5)', ({ it }) => {
        it('lists jobs with the deploy key, in text and with --json', async () => {
            const text = await run([ '-e', 'production' ]);
            const json = await run([ '-e', 'production', '--json' ]);
            const { ok, command, data } = JSON.parse(json.stdout);

            assertEqual(0, text.code);
            assertMatches(/^ID +NAME +STATUS +ATTEMPT +RUN AT\n/, text.stdout);
            assertEqual('5,4,3,2,1', idsIn(text.stdout));
            assertEqual(false, text.stdout.includes('Next:'));
            assertEqual(JOBS_URL, text.requests[0].url.href);
            assertEqual(`Bearer ${ DEPLOY_KEY }`, text.requests[0].authorization);

            assertEqual(0, json.code);
            assertEqual('true admin jobs', `${ ok } ${ command }`);
            assertEqual('environment,origin,jobs,cursor', Object.keys(data).join(','));
            assertEqual(JSON.stringify({ id: JOBS[0].id, ...JOBS[0].attributes }), JSON.stringify(data.jobs[0]));
            assertEqual(null, data.cursor);
        });

        it('prints a next-page command that carries the filters and returns the next page', async () => {
            const argv = [ '-e', 'production', '--name', NAME, '--status', 'failed', '--limit', '1' ];

            for (const fromOutside of [ false, true ]) {
                const { code, stdout, next, requests, project } = await run(argv, { fromOutside });

                assertEqual(0, code);
                assertEqual('5|4|2|1', [ stdout, ...next.map((page) => page.stdout) ].map(idsIn).join('|'));
                assertEqual(true, next.every((page) => page.code === 0));
                assertEqual(fromOutside, stdout.includes(` '${ project }'\n`));

                for (const { url } of requests) {
                    assertEqual(NAME, url.searchParams.get('name'));
                    assertEqual('failed', url.searchParams.get('status'));
                    assertEqual('1', url.searchParams.get('limit'));
                }
            }
        });

        it('carries a filter that starts with "-" to the next page', async () => {
            const site = makeSite();
            const recordRequest = site.fetch;

            // Two pages, whatever the filter.
            site.fetch = async (url, init) => {
                await recordRequest(url, init);
                const cursor = url.searchParams.has('cursor') ? null : 'c1';
                return new Response(JSON.stringify({ data: [ JOBS[0] ], meta: { cursor } }));
            };

            const { next, requests } = await run([ '-e', 'production', '--name=-x y' ], { site });

            assertEqual(1, next.length);
            assertEqual(0, next[0].code);
            assertEqual('-x y,-x y', requests.map(({ url }) => url.searchParams.get('name')).join(','));
        });

        it('exits 2 and quotes the site when it refuses a filter', async () => {
            const site = makeSite(() => [ 400, 'Query parameter "status" must be one of: pending.' ]);

            const text = await run([ '-e', 'production', '--status', 'done' ], { site });
            const json = await run([ '-e', 'production', '--status', 'done', '--json' ], { site });

            assertEqual(2, text.code);
            assertMatches('refused a filter: Query parameter "status"', text.stderr.replace(/\s+/g, ' '));
            assertEqual(2, json.code);
            assertEqual('UsageError', JSON.parse(json.stdout).error.code);
        });

        it('exits 2 and names the plugin when no endpoint answers a list', async () => {
            const site = makeSite(() => [ 404, 'No route found' ]);

            for (const argv of [ [], [ '--schedules' ] ]) {
                const text = await run([ '-e', 'production', ...argv ], { site });
                const json = await run([ '-e', 'production', '--json', ...argv ], { site });
                const { error } = JSON.parse(json.stdout);

                assertEqual('2,2', `${ text.code },${ json.code }`);
                assertMatches('job-queue plugin', text.stderr.replace(/\s+/g, ' '));
                assertEqual('ServerUnreachableError', error.code);
                assertMatches('job-queue plugin', error.message);
            }
        });

        it('reads the list again after a 5xx', async () => {
            let count = 0;
            const site = makeSite(() => {
                count += 1;
                return count === 1 ? [ 500, 'Boom.' ] : null;
            });

            const { code, requests } = await run([ '-e', 'production' ], { site });

            assertEqual('0 2', `${ code } ${ requests.length }`);
        });
    });

    describe('--schedules (CLI-5)', ({ it }) => {
        it('lists the schedules, in text and with --json', async () => {
            const text = await run([ '-e', 'production', '--schedules' ]);
            const json = await run([ '-e', 'production', '--schedules', '--json' ]);

            assertEqual(0, text.code);
            assertMatches(/^send-digest +0 9 \* \* \* +2027-01-01T09:00:00\.000Z +none +none$/m, text.stdout);
            assertEqual(`${ JOBS_URL }/schedules`, text.requests[0].url.href);
            assertEqual(JSON.stringify({
                environment: 'production',
                origin: ORIGIN,
                schedules: [ { name: 'send-digest', ...SCHEDULE.attributes } ],
            }), JSON.stringify(JSON.parse(json.stdout).data));
        });
    });

    describe('--show and --retry (CLI-5)', ({ it }) => {
        const [ { id, attributes } ] = JOBS;

        it('shows one job, in text and with --json', async () => {
            const text = await run([ '-e', 'production', '--show', id ]);
            const json = await run([ '-e', 'production', '--show', id, '--json' ]);

            assertEqual(0, text.code);
            assert(text.stdout.startsWith(`Job ${ id }:\n`), text.stdout);
            assertMatches('payload: {"n":5}', text.stdout);
            assertEqual(`GET ${ JOBS_URL }/${ id }`, `${ text.requests[0].method } ${ text.requests[0].url.href }`);
            assertEqual(
                JSON.stringify({ environment: 'production', origin: ORIGIN, job: { id, ...attributes } }),
                JSON.stringify(JSON.parse(json.stdout).data),
            );
        });

        it('retries one job, naming where it writes first, in text and with --json', async () => {
            const text = await run([ '-e', 'production', '--retry', id ]);
            const json = await run([ '-e', 'production', '--retry', id, '--json' ]);
            const { data } = JSON.parse(json.stdout);

            assertEqual(0, text.code);
            assert(text.stdout.startsWith(`Retrying on production (${ ORIGIN })\nQueued job ${ id }`), text.stdout);
            assertEqual(`POST ${ JOBS_URL }/${ id }/retry`, `${ text.requests[0].method } ${ text.requests[0].url.href }`);
            assertEqual(1, text.requests.length);
            assertEqual('environment,origin,job', Object.keys(data).join(','));
            assertEqual('pending', data.job.status);
        });

        it('exits 33 when no job has the id, in text and with --json', async () => {
            const missing = '7d3c2a44-1f0e-4b7e-8f57-2f6f7a1c9e02';

            for (const [ option, value ] of [ [ '--show', missing ], [ '--retry', missing ], [ '--show', 'schedules' ] ]) {
                const text = await run([ '-e', 'production', option, value ]);
                const json = await run([ '-e', 'production', option, value, '--json' ]);
                const { ok, error, data } = JSON.parse(json.stdout);

                assertEqual('33,33', `${ text.code },${ json.code }`);
                assertMatches('may have been purged', text.stderr.replace(/\s+/g, ' '));
                assertEqual('false JobNotFound 33', `${ ok } ${ error.code } ${ error.exitCode }`);
                assertEqual(JSON.stringify({ id: value }), JSON.stringify(data));
            }
        });

        it('exits 34 when the job can\'t be retried, in text and with --json', async () => {
            const site = makeSite(() => [ 409, 'only failed jobs can be retried' ]);

            const text = await run([ '-e', 'production', '--retry', id ], { site });
            const json = await run([ '-e', 'production', '--retry', id, '--json' ], { site });
            const { error, data } = JSON.parse(json.stdout);

            assertEqual('34,34', `${ text.code },${ json.code }`);
            assertMatches('only failed jobs can be retried', text.stderr.replace(/\s+/g, ' '));
            assertEqual('JobConflict 34', `${ error.code } ${ error.exitCode }`);
            assertEqual(JSON.stringify({ id }), JSON.stringify(data));
        });

        it('sends a retry once when the site answers 5xx or nothing', async () => {
            for (const answer of [ [ 500, 'Boom.' ], [ 502, 'Boom.' ], [ 503, 'Busy.' ], new TypeError('fetch failed') ]) {
                const { code, requests } = await run([ '-e', 'production', '--retry', id ], { site: makeSite(() => answer) });

                assert(code !== 0, 'the command fails');
                assertEqual(1, requests.length);
            }
        });

        it('never prints a deploy key the site sends back', async () => {
            // run() checks each output for the key.
            const refusal = await run([ '-e', 'production', '--retry', id ], { site: makeSite(() => [ 500, `Bad key ${ DEPLOY_KEY }` ]) });
            const conflict = await run([ '-e', 'production', '--retry', id, '--json' ], { site: makeSite(() => [ 409, DEPLOY_KEY ]) });
            const rejected = await run([ '-e', 'production' ], { site: makeSite(() => [ 401, DEPLOY_KEY ]) });

            const site = {
                requests: [],
                fetch: async () => new Response(JSON.stringify({ data: { id, attributes: { payload: { [DEPLOY_KEY]: DEPLOY_KEY } } } })),
            };
            const shown = await run([ '-e', 'production', '--show', id, '--json' ], { site });

            assertEqual('1,34,2,0', [ refusal, conflict, rejected, shown ].map(({ code }) => code).join(','));
            assertMatches('[redacted]', shown.stdout);
        });
    });

    describe('options', ({ it }) => {
        it('exits 2 for options that don\'t go together, or are empty, and sends nothing', async () => {
            const cases = [
                [ [ '--show', 'a', '--retry', 'b' ], 'Pass only one of --show and --retry.' ],
                [ [ '--show', 'a', '--schedules' ], 'Pass only one of --show and --schedules.' ],
                [ [ '--show', 'a', '--status', 'failed' ], '--status filters the list of jobs, and can\'t be used with --show.' ],
                [ [ '--retry', 'a', '--name', 'b', '--cursor', 'c' ], '--name, --cursor filter the list of jobs, and can\'t be used with --retry.' ],
                [ [ '--schedules', '--limit', '1' ], '--limit filters the list of jobs, and can\'t be used with --schedules.' ],
                [ [ '--show', '' ], '--show needs a job id.' ],
                [ [ '--retry', '' ], '--retry needs a job id.' ],
                [ [ '--status', '' ], '--status needs a value.' ],
                [ [ '--cursor', '' ], '--cursor needs a value.' ],
            ];

            for (const [ argv, message ] of cases) {
                const { code, stdout, requests } = await run([ '-e', 'production', '--json', ...argv ]);
                const { error } = JSON.parse(stdout);

                assertEqual('2 UsageError', `${ code } ${ error.code }`);
                assertMatches(message, error.message);
                assertEqual(0, requests.length);
            }
        });

        it('exits 2 for an environment with no origin', async () => {
            const { code, requests } = await run([ '-e', 'staging' ]);

            assertEqual('2 0', `${ code } ${ requests.length }`);
        });

        it('describes itself in --help', async () => {
            const { code, stdout } = await run([ '--help' ]);

            assertEqual(0, code);

            for (const option of [ '--status', '--name', '--limit', '--cursor', '--show', '--retry', '--schedules' ]) {
                assertMatches(option, stdout);
            }
        });
    });
});
