import fsp from 'node:fs/promises';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';
import { discoverRefs } from '../../../../../../plugins/studio/lib/git/protocol/discover.js';
import { postService } from '../../../../../../plugins/studio/lib/git/protocol/http.js';
import { FLUSH_PKT, encodePktLine } from '../../../../../../plugins/studio/lib/git/protocol/pkt-line.js';
import { concatBytes } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';
import { startGitServer } from '../../../helpers/git-server.js';
import { makeScratchDirectory, createBareRepo, revParse } from '../../../helpers/git-fixtures.js';


const OID = 'a'.repeat(40);
const ZERO_OID = '0'.repeat(40);

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

function assertGitError(code, reason, caught) {
    assert(caught, `expected a ${ code } error`);
    assertEqual('GitError', caught.name);
    assertEqual(code, caught.code);
    if (reason) {
        assertEqual(reason, caught.data.reason);
    }
}

function advertisement(service, lines) {
    return concatBytes([
        encodePktLine(`# service=${ service }\n`),
        FLUSH_PKT,
        ...lines.map((line) => encodePktLine(line)),
        FLUSH_PKT,
    ]);
}

// A fake fetch that records requests and answers with a fixed response.
function makeFakeFetch(body, init) {
    const requests = [];
    const fakeFetch = async (url, requestInit) => {
        requests.push({ url, init: requestInit });
        return new Response(body, init);
    };
    return { fakeFetch, requests };
}

function uploadPackResponse(body) {
    return makeFakeFetch(body, {
        status: 200,
        headers: { 'Content-Type': 'application/x-git-upload-pack-advertisement' },
    });
}


describe('git/protocol/discover', ({ before, after, describe }) => {
    let scratch;
    let server;
    let fixture;

    before(async () => {
        scratch = await makeScratchDirectory('discover-');
        fixture = await createBareRepo(scratch, 'repo', { files: { 'a.txt': 'a\n' } });
        server = await startGitServer({ root: scratch });
    }, { timeout: 20000 });

    after(async () => {
        await server?.close();
        await fsp.rm(scratch, { recursive: true, force: true });
    });

    describe('against the local server', ({ it }) => {
        it('discovers git-upload-pack refs and capabilities', async () => {
            const result = await discoverRefs({ url: `${ server.url }/repo.git/`, service: 'git-upload-pack' });

            assertEqual('refs/heads/main', result.symrefs.get('HEAD'));
            assertEqual(await revParse(fixture.gitDir, 'main'), result.refs.get('refs/heads/main'));
            assertEqual(result.refs.get('refs/heads/main'), result.headOid);
            for (const name of [ 'side-band-64k', 'ofs-delta', 'shallow', 'no-progress' ]) {
                assertEqual(true, result.capabilities.get(name), name);
            }
            assertEqual('sha1', result.capabilities.get('object-format'));
            assertMatches(/^git\//, result.capabilities.get('agent'));
        }, { timeout: 10000 });

        it('discovers git-receive-pack refs and capabilities', async () => {
            const result = await discoverRefs({ url: `${ server.url }/repo.git`, service: 'git-receive-pack' });

            assertEqual(await revParse(fixture.gitDir, 'main'), result.refs.get('refs/heads/main'));
            for (const name of [ 'report-status', 'side-band-64k', 'quiet', 'delete-refs', 'ofs-delta' ]) {
                assertEqual(true, result.capabilities.get(name), name);
            }
        }, { timeout: 10000 });

        it('gives HttpError 404 for a missing repository', async () => {
            const caught = await catchAsyncError(() => discoverRefs({ url: `${ server.url }/missing.git`, service: 'git-upload-pack' }));

            assertGitError('HttpError', null, caught);
            assertEqual(404, caught.data.status);
        }, { timeout: 10000 });
    });

    describe('with a fake fetch', ({ it }) => {
        it('sends caller headers plus the required ones to the info/refs URL', async () => {
            const { fakeFetch, requests } = uploadPackResponse(advertisement('git-upload-pack', [
                `${ OID } HEAD\0multi_ack symref=HEAD:refs/heads/main agent=x\n`,
                `${ OID } refs/heads/main\n`,
                `${ OID } refs/tags/v1\n`,
                `${ 'b'.repeat(40) } refs/tags/v1^{}\n`,
            ]));

            const result = await discoverRefs({
                url: 'https://example.com/r.git//',
                service: 'git-upload-pack',
                headers: { Authorization: 'Bearer token' },
                fetch: fakeFetch,
            });

            assertEqual(1, requests.length);
            assertEqual('https://example.com/r.git/info/refs?service=git-upload-pack', requests[0].url);
            assertEqual('Bearer token', requests[0].init.headers.get('authorization'));
            assertEqual('git/lean-git-core', requests[0].init.headers.get('user-agent'));
            assertEqual('HEAD,refs/heads/main,refs/tags/v1', Array.from(result.refs.keys()).join(','));
            assertEqual(OID, result.refs.get('refs/tags/v1'));
            assertEqual(true, result.capabilities.get('multi_ack'));
            assertEqual('x', result.capabilities.get('agent'));
        });

        it('yields zero refs for the empty-repository advertisement', async () => {
            const { fakeFetch } = uploadPackResponse(advertisement('git-upload-pack', [
                `${ ZERO_OID } capabilities^{}\0side-band-64k object-format=sha1\n`,
            ]));

            const result = await discoverRefs({ url: 'https://example.com/r.git', service: 'git-upload-pack', fetch: fakeFetch });

            assertEqual(0, result.refs.size);
            assertEqual(null, result.headOid);
            assertEqual(true, result.capabilities.get('side-band-64k'));
        });

        it('yields zero refs when the ref list is empty', async () => {
            const { fakeFetch } = uploadPackResponse(advertisement('git-upload-pack', []));
            const result = await discoverRefs({ url: 'https://example.com/r.git', service: 'git-upload-pack', fetch: fakeFetch });

            assertEqual(0, result.refs.size);
        });

        it('gives Unsupported for a wrong content type', async () => {
            const { fakeFetch } = makeFakeFetch(`${ OID }\trefs/heads/main\n`, { status: 200, headers: { 'Content-Type': 'text/plain' } });
            const caught = await catchAsyncError(() => discoverRefs({ url: 'https://example.com/r.git', service: 'git-upload-pack', fetch: fakeFetch }));

            assertGitError('Unsupported', 'dumb-http-or-wrong-service', caught);
        });

        it('gives HttpError with the status for 401 and 404', async () => {
            for (const status of [ 401, 404 ]) {
                const { fakeFetch } = makeFakeFetch('denied', { status });
                const caught = await catchAsyncError(() => discoverRefs({ url: 'https://example.com/r.git', service: 'git-upload-pack', fetch: fakeFetch }));

                assertGitError('HttpError', null, caught);
                assertEqual(status, caught.data.status);
                assertEqual('https://example.com/r.git/info/refs?service=git-upload-pack', caught.data.url);
                assertMatches('denied', caught.message);
            }
        });

        it('gives HttpError with retryAfterSeconds for 429 and 503 only', async () => {
            const cases = [
                [ 429, { 'Retry-After': '7' }, 7 ],
                [ 503, {}, null ],
                [ 503, { 'Retry-After': 'later' }, null ],
                [ 429, { 'Retry-After': new Date(Date.now() + 1500).toUTCString() }, 'positive' ],
            ];

            for (const [ status, headers, expected ] of cases) {
                const { fakeFetch, requests } = makeFakeFetch('busy', { status, headers });
                const caught = await catchAsyncError(() => discoverRefs({ url: 'https://example.com/r.git', service: 'git-upload-pack', fetch: fakeFetch }));

                assertGitError('HttpError', null, caught);
                assertEqual(1, requests.length);
                assertEqual(status, caught.data.status);
                if (expected === 'positive') {
                    // An HTTP-date has one-second resolution, so 1 or 2 seconds remain.
                    assert(caught.data.retryAfterSeconds >= 1 && caught.data.retryAfterSeconds <= 2, `got ${ caught.data.retryAfterSeconds }`);
                } else {
                    assertEqual(expected, caught.data.retryAfterSeconds);
                }
            }

            const { fakeFetch } = makeFakeFetch('broken', { status: 500, headers: { 'Retry-After': '7' } });
            const caught = await catchAsyncError(() => discoverRefs({ url: 'https://example.com/r.git', service: 'git-upload-pack', fetch: fakeFetch }));
            assertEqual(500, caught.data.status);
            assertEqual(false, Object.hasOwn(caught.data, 'retryAfterSeconds'));
        });

        it('gives HttpError with a null status when the request fails', async () => {
            const failingFetch = async () => {
                throw new TypeError('network down');
            };
            const caught = await catchAsyncError(() => discoverRefs({ url: 'https://example.com/r.git', service: 'git-upload-pack', fetch: failingFetch }));

            assertGitError('HttpError', null, caught);
            assertEqual(null, caught.data.status);
            assertEqual('TypeError', caught.cause.name);
        });

        it('gives ProtocolError for an ERR line', async () => {
            const { fakeFetch } = uploadPackResponse(concatBytes([ encodePktLine('ERR access denied\n') ]));
            const caught = await catchAsyncError(() => discoverRefs({ url: 'https://example.com/r.git', service: 'git-upload-pack', fetch: fakeFetch }));

            assertGitError('ProtocolError', 'remote-error', caught);
            assertEqual('access denied', caught.data.message);
        });

        it('gives ProtocolError for an ERR line after the service header', async () => {
            const { fakeFetch } = uploadPackResponse(advertisement('git-upload-pack', [ 'ERR repository disabled\n' ]));
            const caught = await catchAsyncError(() => discoverRefs({ url: 'https://example.com/r.git', service: 'git-upload-pack', fetch: fakeFetch }));

            assertGitError('ProtocolError', 'remote-error', caught);
        });

        it('gives ProtocolError for a wrong service header or malformed ref line', async () => {
            const bodies = [
                advertisement('git-receive-pack', [ `${ OID } refs/heads/main\0\n` ]),
                advertisement('git-upload-pack', [ 'nonsense\n' ]),
            ];

            for (const body of bodies) {
                const { fakeFetch } = uploadPackResponse(body);
                const caught = await catchAsyncError(() => discoverRefs({ url: 'https://example.com/r.git', service: 'git-upload-pack', fetch: fakeFetch }));
                assertGitError('ProtocolError', 'bad-advertisement', caught);
            }
        });

        it('gives Unsupported for a sha256 object format', async () => {
            const { fakeFetch } = uploadPackResponse(advertisement('git-upload-pack', [
                `${ OID } refs/heads/main\0object-format=sha256\n`,
            ]));
            const caught = await catchAsyncError(() => discoverRefs({ url: 'https://example.com/r.git', service: 'git-upload-pack', fetch: fakeFetch }));

            assertGitError('Unsupported', 'object-format', caught);
        });
    });

    describe('postService', ({ it }) => {
        it('POSTs the body with the service media types', async () => {
            const { fakeFetch, requests } = makeFakeFetch('', {
                status: 200,
                headers: { 'Content-Type': 'application/x-git-receive-pack-result; charset=utf-8' },
            });
            const body = new Uint8Array([ 1, 2, 3 ]);

            await postService({ url: 'https://example.com/r.git/', service: 'git-receive-pack', body, headers: { 'X-Test': '1' }, fetch: fakeFetch });

            const { url, init } = requests[0];
            assertEqual('https://example.com/r.git/git-receive-pack', url);
            assertEqual('POST', init.method);
            assertEqual(body, init.body);
            assertEqual('application/x-git-receive-pack-request', init.headers.get('content-type'));
            assertEqual('application/x-git-receive-pack-result', init.headers.get('accept'));
            assertEqual('1', init.headers.get('x-test'));
        });

        it('rejects an unknown service', async () => {
            const caught = await catchAsyncError(() => postService({ url: 'https://example.com/r.git', service: 'git-bogus', body: new Uint8Array(0) }));

            assertGitError('InvalidArgument', null, caught);
        });
    });
});
