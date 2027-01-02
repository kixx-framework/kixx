import { describe } from 'kixx-test';
import {
    assert,
    assertEqual,
    assertFalsy,
    assertMatches,
    assertNotEqual,
    assertNotMatches,
} from 'kixx-assert';

import HyperviewService from '../../../kixx/hyperview/hyperview-service.js';
import {
    JsonContentObject,
    TextContentObject,
} from '../../../kixx/content-addressable-store/content-object.js';
import ServerResponse from '../../../kixx/http-router/server-response.js';
import {
    isValidPathname,
    normalizePathname,
} from '../../../kixx/content-addressable-store/content-layout.js';


// A sentinel rather than a real RequestContext. Every content read is supposed
// to receive this exact object, so identity is what the tests assert on.
const CONTEXT = { name: 'test-request-context' };


function catchAsyncError(fn) {
    return fn().then(
        () => null,
        (error) => error,
    );
}

function makeStats(pathname, hash) {
    return { pathname, hash, size: 0, metadata: null };
}

function makeJsonObject(pathname, hash, value) {
    return new JsonContentObject(JSON.stringify(value), makeStats(pathname, hash));
}

function makeTextObject(pathname, hash, text) {
    return new TextContentObject(text, makeStats(pathname, hash));
}

function makeLogger() {
    const noop = () => {};
    const child = { debug: noop, info: noop, warn: noop, error: noop };
    return { createChild: () => child };
}

/**
 * A fake ContentSnapshot.
 *
 * The spec describes published content in the shape a test wants to talk about;
 * this converts it into the ContentObject instances the real snapshot returns,
 * and records every call so the tests can assert on the context argument and on
 * how often the service went back to the store.
 */
function makeContentSnapshot(spec) {
    const {
        pages = {},
        globalPartials = null,
        globalPartialsHash = 'global-partials-hash-1',
        baseTemplates = null,
        baseTemplatesHash = 'base-templates-hash-1',
        staticAssets = null,
        staticAssetsHash = 'static-assets-hash-1',
        suppliedContent,
    } = spec ?? {};

    const calls = [];
    let listStaticAssetsCalls = 0;

    function record(method, context, pathname) {
        calls.push({ method, context, pathname });
    }

    return {
        calls,

        // Left undefined unless a test supplies content, as on the fakes
        // written before supplied content existed.
        suppliedContent,

        get listStaticAssetsCalls() {
            return listStaticAssetsCalls;
        },

        callsTo(method) {
            return calls.filter((entry) => entry.method === method);
        },

        statGlobalTemplatePartials() {
            if (!globalPartials) {
                return null;
            }
            return makeStats('/templates/partials.json', globalPartialsHash);
        },

        async getGlobalTemplatePartials(context) {
            record('getGlobalTemplatePartials', context);
            if (!globalPartials) {
                return null;
            }
            return makeJsonObject('/templates/partials.json', globalPartialsHash, globalPartials);
        },

        statBaseTemplates() {
            if (!baseTemplates) {
                return null;
            }
            return makeStats('/templates/base-templates.json', baseTemplatesHash);
        },

        async getBaseTemplates(context) {
            record('getBaseTemplates', context);
            if (!baseTemplates) {
                return null;
            }
            return makeJsonObject('/templates/base-templates.json', baseTemplatesHash, baseTemplates);
        },

        statStaticAssets() {
            if (!staticAssets) {
                return null;
            }
            return makeStats('/assets', staticAssetsHash);
        },

        listStaticAssets() {
            listStaticAssetsCalls += 1;
            return staticAssets ?? [];
        },

        async batchGetPageAssets(context, pathname) {
            record('batchGetPageAssets', context, pathname);

            const page = pages[pathname];
            if (!page) {
                return null;
            }

            const hash = page.hash ?? `${ pathname }-hash-1`;
            const directory = pathname === '/' ? '' : pathname;

            const pageDataFiles = (page.pageData ?? []).map((json, index) => {
                return makeJsonObject(`/pages${ directory }/page.json#${ index }`, `${ hash }-data-${ index }`, json);
            });

            let template = null;
            if (page.template) {
                template = makeTextObject(
                    `/pages${ directory }/page.html`,
                    page.templateHash ?? `${ hash }-template`,
                    page.template,
                );
            }

            let partials = null;
            if (page.partials) {
                partials = makeJsonObject(
                    `/pages${ directory }/partials.json`,
                    page.partialsHash ?? `${ hash }-partials`,
                    page.partials,
                );
            }

            let includes = null;
            if (page.includes) {
                includes = makeJsonObject(
                    `/pages${ directory }/includes.json`,
                    `${ hash }-includes`,
                    page.includes,
                );
            }

            return { hash, pageDataFiles, template, partials, includes };
        },
    };
}

// A fake ContentAddressableStore. The pure pathname and hashing methods
// delegate to nothing platform-specific, so they are implemented here in the
// same terms the real store uses rather than mocked away.
function makeContentAddressableStore(snapshot) {
    return {
        snapshot,

        openSnapshotCalls: [],

        normalizePathname,

        isValidPathname,

        async hashString(value) {
            return `H(${ value })`;
        },

        async hashSet(value) {
            return `S(${ JSON.stringify(value) })`;
        },

        async openSnapshot(context) {
            this.openSnapshotCalls.push(context);
            return snapshot;
        },
    };
}

function makeKvStore(seed) {
    const store = new Map(Object.entries(seed ?? {}));
    const gets = [];
    const puts = [];

    return {
        gets,
        puts,

        async get(context, key, options) {
            gets.push({ context, key, options });
            return store.has(key) ? store.get(key) : null;
        },

        async put(context, key, value, options) {
            puts.push({ context, key, value, options });
            store.set(key, value);
        },
    };
}

function makeRequest(href) {
    return { url: new URL(href ?? 'https://www.example.com/') };
}

function makeSubject(spec, options) {
    const snapshot = makeContentSnapshot(spec);
    const contentAddressableStore = makeContentAddressableStore(snapshot);
    const kvStore = options?.withoutKvStore ? undefined : makeKvStore(options?.kvSeed);

    const service = new HyperviewService({
        logger: makeLogger(),
        ...options?.serviceOptions,
    });

    service.initialize({ contentAddressableStore, kvStore });

    return { service, snapshot, contentAddressableStore, kvStore };
}

// The content spec every render-mode test starts from: one page with its own
// template and partials, one global partial the page overrides, and one base
// template.
function makeDefaultSpec() {
    return {
        pages: {
            '/': {
                pageData: [{ page: { title: 'Home' } }],
                template: '<main>{{> byline }}{{> footer }}</main>',
                partials: [
                    { id: 'byline', source: '<p>{{ page.title }}</p>' },
                ],
            },
        },
        globalPartials: [
            { id: 'byline', source: '<p>GLOBAL BYLINE</p>' },
            { id: 'footer', source: '<footer>{{ page.title }}</footer>' },
        ],
        baseTemplates: [
            { id: 'main', source: '<html><body>{{{ body }}}</body></html>' },
        ],
    };
}

function makeFullPageOptions(overrides) {
    return { baseTemplateId: 'main', ...overrides };
}


describe('HyperviewService', ({ describe }) => {

    describe('renderPage() full page render', ({ it }) => {

        it('requires a URL and plain runtime props', async () => {
            const { service } = makeSubject(makeDefaultSpec());

            const withoutUrl = await catchAsyncError(() => service.renderPage(CONTEXT, { props: {} }));
            const withoutProps = await catchAsyncError(() => service.renderPage(CONTEXT, {
                url: makeRequest().url,
            }));

            assertEqual('AssertionError', withoutUrl.name);
            assertMatches('options.url', withoutUrl.message);
            assertEqual('AssertionError', withoutProps.name);
            assertMatches('options.props', withoutProps.message);
        });

        it('wraps the rendered page template in the base template', async () => {
            const { service } = makeSubject(makeDefaultSpec());
            const result = await service.renderPage(
                CONTEXT,
                {
                    ...makeFullPageOptions(),
                    props: {},
                    url: makeRequest().url,
                },
            );

            assertEqual('hypertext', result.type);
            assertEqual(
                '<html><body><main><p>Home</p><footer>Home</footer></main></body></html>',
                result.hypertext,
            );
        });

        it('passes the request context to every content read', async () => {
            const { snapshot } = await renderDefaultPage();

            assert(snapshot.calls.length > 0, 'expected content reads');

            for (const call of snapshot.calls) {
                assertEqual(CONTEXT, call.context, `${ call.method } received the context`);
            }
        });

        it('reads the page assets under the normalized request pathname', async () => {
            const { snapshot } = await renderDefaultPage({ href: 'https://www.example.com/' });

            assertEqual('/', snapshot.callsTo('batchGetPageAssets')[0].pathname);
        });

        it('layers page partials over global partials of the same name', async () => {
            const { service } = makeSubject(makeDefaultSpec());
            const response = new ServerResponse();

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                response,
                makeFullPageOptions(),
            );

            // The page publishes its own "byline"; the global bundle's is shadowed.
            assertMatches('<p>Home</p>', response.body);
            assertFalsy(response.body.includes('GLOBAL BYLINE'));
            // "footer" exists only globally, so it still resolves.
            assertMatches('<footer>Home</footer>', response.body);
        });

        it('exposes the published includes content to the template', async () => {
            const spec = makeDefaultSpec();
            spec.pages['/'].template = '<main>{{ includes.intro }}</main>';
            spec.pages['/'].includes = { intro: 'An introduction.' };

            const { service } = makeSubject(spec);
            const response = new ServerResponse();

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                response,
                makeFullPageOptions(),
            );

            assertMatches('An introduction.', response.body);
        });

        it('renders an empty string for includes when the page publishes none', async () => {
            const spec = makeDefaultSpec();
            spec.pages['/'].template = '<main>[{{ includes.intro }}]</main>';

            const { service } = makeSubject(spec);
            const response = new ServerResponse();

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                response,
                makeFullPageOptions(),
            );

            assertMatches('<main>[]</main>', response.body);
        });

        it('renders response props into the page context', async () => {
            const spec = makeDefaultSpec();
            spec.pages['/'].template = '<main>{{ greeting }}</main>';

            const { service } = makeSubject(spec);
            const response = new ServerResponse();
            response.updateProps({ greeting: 'Hello' });

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                response,
                makeFullPageOptions(),
            );

            assertMatches('<main>Hello</main>', response.body);
        });

        it('returns a value without accepting or mutating a response', async () => {
            const { service } = makeSubject(makeDefaultSpec());
            const response = new ServerResponse();
            response.status = 404;

            const result = await service.renderPage(
                CONTEXT,
                {
                    ...makeFullPageOptions(),
                    props: response.props,
                    url: makeRequest().url,
                },
            );

            assertEqual('hypertext', result.type);
            assertEqual(404, response.status);
            assertEqual(null, response.body);
        });

        it('throws NotFoundError when no page is published at the pathname', async () => {
            const { service } = makeSubject(makeDefaultSpec());

            const caught = await catchAsyncError(() => {
                return renderPageToResponse(service,
                    CONTEXT,
                    makeRequest('https://www.example.com/missing'),
                    new ServerResponse(),
                    makeFullPageOptions(),
                );
            });

            assert(caught, 'expected an error to be thrown');
            assertEqual('NotFoundError', caught.name);
            assertMatches('/missing', caught.message);
        });

        it('throws NotFoundError when the request pathname cannot identify content', async () => {
            const { service, contentAddressableStore } = makeSubject(makeDefaultSpec(), {
                serviceOptions: { allowJsonResponse: true },
            });

            const caught = await catchAsyncError(() => {
                return service.renderPage(CONTEXT, {
                    ...makeFullPageOptions(),
                    props: {},
                    url: makeRequest('https://www.example.com/.well-known/appspecific/com.chrome.devtools.json').url,
                });
            });

            assert(caught, 'expected an error to be thrown');
            assertEqual('NotFoundError', caught.name);
            assertMatches('/.well-known/appspecific/com.chrome.devtools.json', caught.message);
            assertEqual(0, contentAddressableStore.openSnapshotCalls.length);
        });

        it('asserts when an explicit page pathname is not canonical', async () => {
            const { service } = makeSubject(makeDefaultSpec());

            const caught = await catchAsyncError(() => {
                return service.renderPage(CONTEXT, {
                    ...makeFullPageOptions({ pathname: '/Invalid' }),
                    props: {},
                    url: makeRequest().url,
                });
            });

            assert(caught, 'expected an error to be thrown');
            assertEqual('AssertionError', caught.name);
            assertMatches('options.pathname', caught.message);
        });

        it('throws NotFoundError when the page directory publishes no template', async () => {
            // An ancestor directory may publish metadata to supply defaults for its
            // descendants without being a page in its own right.
            const spec = makeDefaultSpec();
            spec.pages['/blog'] = { pageData: [{ page: { title: 'Blog' } }] };

            const { service } = makeSubject(spec);

            const caught = await catchAsyncError(() => {
                return renderPageToResponse(service,
                    CONTEXT,
                    makeRequest('https://www.example.com/blog'),
                    new ServerResponse(),
                    makeFullPageOptions(),
                );
            });

            assert(caught, 'expected an error to be thrown');
            assertEqual('NotFoundError', caught.name);
        });

        it('throws when the requested base template is not published', async () => {
            const { service } = makeSubject(makeDefaultSpec());

            const caught = await catchAsyncError(() => {
                return renderPageToResponse(service,
                    CONTEXT,
                    makeRequest(),
                    new ServerResponse(),
                    makeFullPageOptions({ baseTemplateId: 'nope' }),
                );
            });

            assert(caught, 'expected an error to be thrown');
            assertEqual('AssertionError', caught.name);
            assertMatches('nope', caught.message);
        });
    });

    describe('renderPage() partial render', ({ it }) => {

        it('renders only the named page partial', async () => {
            const { service } = makeSubject(makeDefaultSpec());
            const response = new ServerResponse();

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                response,
                { partial: 'byline' },
            );

            assertEqual('<p>Home</p>', response.body);
        });

        it('resolves partials referenced from within the rendered partial', async () => {
            const spec = makeDefaultSpec();
            spec.pages['/'].partials = [
                { id: 'byline', source: '<p>{{ page.title }}{{> footer }}</p>' },
            ];

            const { service } = makeSubject(spec);
            const response = new ServerResponse();

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                response,
                { partial: 'byline' },
            );

            assertEqual('<p>Home<footer>Home</footer></p>', response.body);
        });

        it('never reads the base templates', async () => {
            const { service, snapshot } = makeSubject(makeDefaultSpec());

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                new ServerResponse(),
                { partial: 'byline' },
            );

            assertEqual(0, snapshot.callsTo('getBaseTemplates').length);
        });

        // A request header can name the partial, so a bad name must never be an
        // unexpected error, which stops a Node.js server.
        it('answers a partial the page does not have as not found, before the page cache', async () => {
            const withoutPartials = makeDefaultSpec();
            delete withoutPartials.pages['/'].partials;

            // "footer" is a global partial, and not one of the page's own.
            for (const [ spec, partial ] of [
                [ makeDefaultSpec(), 'nope' ],
                [ makeDefaultSpec(), 'footer' ],
                [ makeDefaultSpec(), 'constructor' ],
                [ withoutPartials, 'byline' ],
            ]) {
                const { service, kvStore } = makeSubject(spec);

                const caught = await catchAsyncError(() => {
                    return service.renderPage(CONTEXT, { url: makeRequest().url, props: {}, partial, usePageCache: true });
                });

                assertEqual('NotFoundError', caught?.name, partial);
                assertEqual(true, caught.expected);
                assertEqual(404, caught.httpStatusCode);
                assertFalsy(caught.message.includes(partial), 'the message does not echo the name');
                assertEqual(0, kvStore.gets.length);
            }
        });

        it('refuses a malformed partial name as a bad request, before any content read', async () => {
            for (const partial of [ '', ' ', '..', '../secret', 'a//b', '.hidden', 'Byline', 'by line', 'a, b', 'caf\u00e9', 42 ]) {
                const { service, snapshot } = makeSubject(makeDefaultSpec());

                const caught = await catchAsyncError(() => {
                    return service.renderPage(CONTEXT, { url: makeRequest().url, props: {}, partial });
                });

                assertEqual('BadRequestError', caught?.name, `partial "${ partial }"`);
                assertEqual(true, caught.expected);
                assertEqual(400, caught.httpStatusCode);
                assertEqual('The name of the requested page partial is not valid', caught.message);
                assertEqual(0, snapshot.calls.length);
            }
        });
    });

    describe('renderPage() log entries', ({ it }) => {

        // A query string can hold a credential, such as an invite token.
        it('hold no query string, in any render mode or page cache outcome', async () => {
            const url = new URL('https://www.example.com/?token=the-secret');

            for (const mode of [ { partial: 'byline' }, { skipBaseRender: true }, { baseTemplateId: 'main' } ]) {
                const entries = [];
                const record = (...args) => entries.push(args);
                const child = { debug: record, info: record, warn: record, error: record };
                const { service } = makeSubject(makeDefaultSpec(), {
                    serviceOptions: { logger: { createChild: () => child } },
                });

                // A page cache miss, then a hit.
                for (let i = 0; i < 2; i += 1) {
                    // eslint-disable-next-line no-await-in-loop
                    await service.renderPage(CONTEXT, { url, props: {}, usePageCache: true, ...mode });
                }

                const messages = entries.map(([ message ]) => message);

                assert(messages.includes('cached page miss'));
                assert(messages.includes('cached page hit'));
                for (const [ , info ] of entries) {
                    // The key is a hash of the URL, but for this file's fake store.
                    const { key, ...fields } = info;

                    assertEqual('/', fields.pathname);
                    assertFalsy(JSON.stringify(fields).includes('the-secret'), String(key));
                }
            }
        });
    });

    describe('renderPage() skipBaseRender', ({ it }) => {

        it('renders the page template without the surrounding document', async () => {
            const { service } = makeSubject(makeDefaultSpec());
            const response = new ServerResponse();

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                response,
                { skipBaseRender: true },
            );

            assertEqual('<main><p>Home</p><footer>Home</footer></main>', response.body);
        });

        it('never reads the base templates', async () => {
            const { service, snapshot } = makeSubject(makeDefaultSpec());

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                new ServerResponse(),
                { skipBaseRender: true },
            );

            assertEqual(0, snapshot.callsTo('getBaseTemplates').length);
        });
    });

    describe('renderPage() metadata mini templates', ({ it }) => {

        it('renders a templated page title against the merged context', async () => {
            const spec = makeDefaultSpec();
            spec.pages['/'].pageData = [
                {
                    page: { title: { template: '{{ author }} — Example' } },
                    author: 'Rakim',
                },
            ];
            spec.pages['/'].template = '<main>{{ page.title }}</main>';

            const { service } = makeSubject(spec);
            const response = new ServerResponse();

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                response,
                makeFullPageOptions(),
            );

            assertMatches('<main>Rakim — Example</main>', response.body);
        });

        it('renders a templated title against values supplied by response props', async () => {
            const spec = makeDefaultSpec();
            spec.pages['/'].pageData = [
                { page: { title: { template: 'Post: {{ post.name }}' } } },
            ];
            spec.pages['/'].template = '<main>{{ page.title }}</main>';

            const { service } = makeSubject(spec);
            const response = new ServerResponse();
            response.updateProps({ post: { name: 'Follow the Leader' } });

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                response,
                makeFullPageOptions(),
            );

            assertMatches('<main>Post: Follow the Leader</main>', response.body);
        });

        it('renders a templated page description', async () => {
            const spec = makeDefaultSpec();
            spec.pages['/'].pageData = [
                {
                    page: { description: { template: 'About {{ subject }}' } },
                    subject: 'hypermedia',
                },
            ];
            spec.pages['/'].template = '<main>{{ page.description }}</main>';

            const { service } = makeSubject(spec);
            const response = new ServerResponse();

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                response,
                makeFullPageOptions(),
            );

            assertMatches('<main>About hypermedia</main>', response.body);
        });

        it('leaves a plain-string title untouched', async () => {
            const spec = makeDefaultSpec();
            spec.pages['/'].template = '<main>{{ page.title }}</main>';

            const { service } = makeSubject(spec);
            const response = new ServerResponse();

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                response,
                makeFullPageOptions(),
            );

            assertMatches('<main>Home</main>', response.body);
        });
    });

    describe('renderPage() pathnames', ({ it }) => {
        const SPEC = makeDefaultSpec();
        SPEC.pages['/blog/post'] = SPEC.pages['/'];

        async function render(pathname, allowJsonResponse) {
            const { service } = makeSubject(SPEC, { serviceOptions: { allowJsonResponse } });

            try {
                const result = await service.renderPage(CONTEXT, {
                    ...makeFullPageOptions(),
                    props: {},
                    url: new URL(`https://www.example.com${ pathname }`),
                });
                return result.type;
            } catch (error) {
                assertEqual(true, error.expected);
                return error.name;
            }
        }

        it('has no page at a pathname with an empty segment, with JSON responses on or off', async () => {
            const pathnames = [
                '//', '///', '//blog/post', '///blog/post', '/blog//post', '/blog/post//',
                '/blog/post//index.json', '//blog/post.json', '/blog//post.json', '//index.json',
            ];

            for (const allowJsonResponse of [ true, false ]) {
                for (const pathname of pathnames) {
                    // eslint-disable-next-line no-await-in-loop
                    assertEqual('NotFoundError', await render(pathname, allowJsonResponse), pathname);
                }
            }
        });

        it('has the page at its pathname, with or without one trailing slash', async () => {
            for (const pathname of [ '/', '/blog/post', '/blog/post/', '/Blog/Post/', '/blog/post?next=//x' ]) {
                // eslint-disable-next-line no-await-in-loop
                assertEqual('hypertext', await render(pathname, true), pathname);
            }

            for (const pathname of [ '/index.json', '/blog/post.json', '/blog/post/index.json' ]) {
                // eslint-disable-next-line no-await-in-loop
                assertEqual('page-context', await render(pathname, true), pathname);
            }
        });
    });

    describe('renderPage() JSON response', ({ it }) => {

        it('returns the assembled page context for a ".json" pathname', async () => {
            const { service } = makeSubject(makeDefaultSpec(), {
                serviceOptions: { allowJsonResponse: true },
            });
            const result = await service.renderPage(
                CONTEXT,
                {
                    ...makeFullPageOptions(),
                    props: {},
                    url: makeRequest('https://www.example.com/index.json').url,
                },
            );

            assertEqual('page-context', result.type);
            assertEqual('Home', result.pageContext.page.title);
            assertEqual('/', result.pageContext.pathname);
        });

        it('carries the includes content in the JSON context', async () => {
            const spec = makeDefaultSpec();
            spec.pages['/'].includes = { intro: 'An introduction.' };

            const { service } = makeSubject(spec, {
                serviceOptions: { allowJsonResponse: true },
            });
            const response = new ServerResponse();

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest('https://www.example.com/index.json'),
                response,
                makeFullPageOptions(),
            );

            const context = JSON.parse(response.body);
            assertEqual('An introduction.', context.includes.intro);
        });

        it('does not strip the ".json" suffix when JSON responses are disabled', async () => {
            // With the suffix left in place the pathname names no published page,
            // which is the behavior that keeps the affordance off by default.
            const { service } = makeSubject(makeDefaultSpec());

            const caught = await catchAsyncError(() => {
                return renderPageToResponse(service,
                    CONTEXT,
                    makeRequest('https://www.example.com/index.json'),
                    new ServerResponse(),
                    makeFullPageOptions(),
                );
            });

            assert(caught, 'expected an error to be thrown');
            assertEqual('NotFoundError', caught.name);
        });

        it('renders hypertext when the client asks by Accept header alone', async () => {
            // There is no content negotiation: only the pathname suffix selects JSON.
            const { service } = makeSubject(makeDefaultSpec(), {
                serviceOptions: { allowJsonResponse: true },
            });
            const request = makeRequest();
            request.headers = new Headers({ accept: 'application/json' });
            const response = new ServerResponse();

            await renderPageToResponse(service, CONTEXT, request, response, makeFullPageOptions());

            assertMatches('<html>', response.body);
        });

        it('never reads or writes the page cache', async () => {
            const { service, kvStore } = makeSubject(makeDefaultSpec(), {
                serviceOptions: { allowJsonResponse: true, usePageCache: true },
            });

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest('https://www.example.com/index.json'),
                new ServerResponse(),
                makeFullPageOptions(),
            );

            assertEqual(0, kvStore.gets.length);
            assertEqual(0, kvStore.puts.length);
        });
    });

    describe('static asset context', ({ it }) => {
        it('builds one asset map per assets tree hash across renders', async () => {
            const spec = makeDefaultSpec();
            spec.staticAssets = [ { pathname: '/site.css', hash: 'asset-hash' } ];
            const { service, snapshot } = makeSubject(spec);

            await renderPageToResponse(service, CONTEXT, makeRequest(), new ServerResponse(), makeFullPageOptions());
            await renderPageToResponse(service, CONTEXT, makeRequest(), new ServerResponse(), makeFullPageOptions());

            assertEqual(1, snapshot.listStaticAssetsCalls);
        });

        it('resolves assetUrl in an each section and a partial', async () => {
            const spec = makeDefaultSpec();
            spec.staticAssets = [ { pathname: '/site.css', hash: 'asset-hash' } ];
            spec.pages['/'].pageData = [ { values: [ { path: '/site.css' } ] } ];
            spec.pages['/'].template = '{{#each values as |item| }}{{ assetUrl assets item.path }}{{/each}}{{> asset }}';
            spec.pages['/'].partials = [ { id: 'asset', source: '{{ assetUrl assets "/site.css" }}' } ];
            spec.baseTemplates = [ { id: 'main', source: '{{{ body }}}' } ];
            const { service } = makeSubject(spec);

            const result = await service.renderPage(CONTEXT, {
                ...makeFullPageOptions(),
                props: {},
                url: makeRequest().url,
            });

            assertEqual('/assets/asset-hash/site.css/assets/asset-hash/site.css', result.hypertext);
        });
    });

    describe('renderPage() page cache', ({ it }) => {

        async function renderForCacheKey(options, spec) {
            const { service, kvStore } = makeSubject(spec ?? makeDefaultSpec(), {
                serviceOptions: { usePageCache: true },
            });

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                new ServerResponse(),
                options,
            );

            assertEqual(1, kvStore.puts.length);
            return kvStore.puts[0].key;
        }

        it('writes the rendered page under a hashed key', async () => {
            const key = await renderForCacheKey(makeFullPageOptions());

            assertMatches('hyperview_page_cache#', key);
        });

        it('gives the three render modes three distinct keys for one URL', async () => {
            const fullPage = await renderForCacheKey(makeFullPageOptions());
            const pageTemplate = await renderForCacheKey({ skipBaseRender: true });
            const partial = await renderForCacheKey({ partial: 'byline' });

            assertNotEqual(fullPage, pageTemplate);
            assertNotEqual(fullPage, partial);
            assertNotEqual(pageTemplate, partial);
        });

        it('gives two partials of one page distinct keys', async () => {
            const spec = makeDefaultSpec();
            spec.pages['/'].partials = [
                { id: 'byline', source: '<p>{{ page.title }}</p>' },
                { id: 'aside', source: '<aside>{{ page.title }}</aside>' },
            ];

            const byline = await renderForCacheKey({ partial: 'byline' }, spec);
            const aside = await renderForCacheKey({ partial: 'aside' }, spec);

            assertNotEqual(byline, aside);
        });

        it('changes the key when the page content changes', async () => {
            const before = await renderForCacheKey(makeFullPageOptions());

            const spec = makeDefaultSpec();
            spec.pages['/'].hash = 'a-different-page-hash';
            const after = await renderForCacheKey(makeFullPageOptions(), spec);

            assertNotEqual(before, after);
        });

        it('changes the key when the global partial bundle changes', async () => {
            // page.hash covers only the page's own files, so the shared bundle has
            // to be folded in separately or an edited global partial would keep
            // serving the old output.
            const before = await renderForCacheKey(makeFullPageOptions());

            const spec = makeDefaultSpec();
            spec.globalPartialsHash = 'global-partials-hash-2';
            const after = await renderForCacheKey(makeFullPageOptions(), spec);

            assertNotEqual(before, after);
        });

        it('changes the key when only the static assets tree changes', async () => {
            const before = await renderForCacheKey(makeFullPageOptions());

            const spec = makeDefaultSpec();
            spec.staticAssets = [ { pathname: '/site.css', hash: 'asset-hash' } ];
            spec.staticAssetsHash = 'static-assets-hash-2';
            const after = await renderForCacheKey(makeFullPageOptions(), spec);

            assertNotEqual(before, after);
        });

        it('changes the full-page key when the base template bundle changes', async () => {
            const before = await renderForCacheKey(makeFullPageOptions());

            const spec = makeDefaultSpec();
            spec.baseTemplatesHash = 'base-templates-hash-2';
            const after = await renderForCacheKey(makeFullPageOptions(), spec);

            assertNotEqual(before, after);
        });

        it('leaves the page-template key unchanged when the base templates change', async () => {
            // Only a full-page render depends on the base template bundle.
            const before = await renderForCacheKey({ skipBaseRender: true });

            const spec = makeDefaultSpec();
            spec.baseTemplatesHash = 'base-templates-hash-2';
            const after = await renderForCacheKey({ skipBaseRender: true }, spec);

            assertEqual(before, after);
        });

        it('changes the key when the base template id changes', async () => {
            const spec = makeDefaultSpec();
            spec.baseTemplates = [
                { id: 'main', source: '<html><body>{{{ body }}}</body></html>' },
                { id: 'bare', source: '<html>{{{ body }}}</html>' },
            ];

            const main = await renderForCacheKey(makeFullPageOptions(), spec);
            const bare = await renderForCacheKey(makeFullPageOptions({ baseTemplateId: 'bare' }), spec);

            assertNotEqual(main, bare);
        });

        it('returns the cached hypertext without rendering on a hit', async () => {
            const { service, kvStore } = makeSubject(makeDefaultSpec(), {
                serviceOptions: { usePageCache: true },
            });

            const first = new ServerResponse();
            await renderPageToResponse(service, CONTEXT, makeRequest(), first, makeFullPageOptions());

            const key = kvStore.puts[0].key;
            const seeded = makeSubject(makeDefaultSpec(), {
                serviceOptions: { usePageCache: true },
                kvSeed: { [key]: 'CACHED OUTPUT' },
            });

            const second = new ServerResponse();
            await renderPageToResponse(seeded.service,
                CONTEXT,
                makeRequest(),
                second,
                makeFullPageOptions(),
            );

            assertEqual('CACHED OUTPUT', second.body);
            assertEqual(0, seeded.kvStore.puts.length);
            // A hit still costs the page read, because the page hash is part of
            // the key it was looked up by.
            assertEqual(0, seeded.snapshot.callsTo('getBaseTemplates').length);
        });

        it('reads with the configured cache TTL', async () => {
            const { service, kvStore } = makeSubject(makeDefaultSpec(), {
                serviceOptions: { usePageCache: true, pageCacheReadTtlSeconds: 60 },
            });

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                new ServerResponse(),
                makeFullPageOptions(),
            );

            assertEqual(60, kvStore.gets[0].options.cacheTtl);
        });

        it('writes with the configured expiration', async () => {
            const { service, kvStore } = makeSubject(makeDefaultSpec(), {
                serviceOptions: { usePageCache: true, pageCacheExpirationSeconds: 120 },
            });

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                new ServerResponse(),
                makeFullPageOptions(),
            );

            assertEqual(120, kvStore.puts[0].options.ttlSeconds);
        });

        it('neither reads nor writes when the page cache is off', async () => {
            const { service, kvStore } = makeSubject(makeDefaultSpec());

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                new ServerResponse(),
                makeFullPageOptions(),
            );

            assertEqual(0, kvStore.gets.length);
            assertEqual(0, kvStore.puts.length);
        });

        it('reads and writes one key when every hash, the props, the URL, and the mode are equal (CONT-13)', async () => {
            // The key is made of content hashes, so equal content means an equal
            // key: the second render must find what the first one wrote.
            const spec = makeDefaultSpec();
            spec.staticAssets = [{ pathname: 'site.css', hash: 'asset-hash' }];

            const { service, kvStore } = makeSubject(spec, {
                serviceOptions: { usePageCache: true },
            });

            const renders = [];
            for (let i = 0; i < 2; i += 1) {
                const response = new ServerResponse();
                response.updateProps({ viewer: 'alice' });
                renders.push(await renderPageToResponse(service,
                    CONTEXT,
                    makeRequest('https://www.example.com/?page=1'),
                    response,
                    makeFullPageOptions(),
                ));
            }

            assertEqual(2, kvStore.gets.length);
            assertEqual(1, kvStore.puts.length, 'the second render is served from the cache');
            assertEqual(kvStore.puts[0].key, kvStore.gets[0].key);
            assertEqual(kvStore.puts[0].key, kvStore.gets[1].key);
            assertEqual(renders[0].body, renders[1].body);

            // A separate service over equal content derives the same key.
            const other = makeSubject(spec, { serviceOptions: { usePageCache: true } });
            const response = new ServerResponse();
            response.updateProps({ viewer: 'alice' });
            await renderPageToResponse(other.service,
                CONTEXT,
                makeRequest('https://www.example.com/?page=1'),
                response,
                makeFullPageOptions(),
            );

            assertEqual(kvStore.puts[0].key, other.kvStore.puts[0].key);
        });

        it('uses a custom cacheKey in place of the URL', async () => {
            const fromUrl = await renderForCacheKey(makeFullPageOptions());
            const custom = await renderForCacheKey(makeFullPageOptions({ cacheKey: 'custom-identity' }));

            assertNotEqual(fromUrl, custom);
        });

        it('distinguishes two URLs of the same page by query string', async () => {
            const { service, kvStore } = makeSubject(makeDefaultSpec(), {
                serviceOptions: { usePageCache: true },
            });

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest('https://www.example.com/?page=1'),
                new ServerResponse(),
                makeFullPageOptions(),
            );
            await renderPageToResponse(service,
                CONTEXT,
                makeRequest('https://www.example.com/?page=2'),
                new ServerResponse(),
                makeFullPageOptions(),
            );

            assertNotEqual(kvStore.puts[0].key, kvStore.puts[1].key);
        });
    });

    describe('renderPage() props in the page cache key', ({ it }) => {

        async function keyForProps(props, options) {
            const { service, kvStore } = makeSubject(makeDefaultSpec(), {
                serviceOptions: { usePageCache: true },
            });
            const response = new ServerResponse();
            response.updateProps(props);

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                response,
                makeFullPageOptions(options),
            );

            return kvStore.puts[0].key;
        }

        it('includes the props by default whenever the page cache is on', async () => {
            // This default is a safety property, not an optimization: without it a
            // page rendered for one signed-in user is served to the next.
            const alice = await keyForProps({ viewer: 'alice' });
            const bob = await keyForProps({ viewer: 'bob' });

            assertNotEqual(alice, bob);
        });

        it('produces one key for equal props', async () => {
            const first = await keyForProps({ viewer: 'alice' });
            const second = await keyForProps({ viewer: 'alice' });

            assertEqual(first, second);
        });

        it('collapses differing props into one key when explicitly disabled', async () => {
            const alice = await keyForProps({ viewer: 'alice' }, { includePropsInCacheKey: false });
            const bob = await keyForProps({ viewer: 'bob' }, { includePropsInCacheKey: false });

            assertEqual(alice, bob);
        });

        it('uses a supplied propsHashFunction to derive the props component', async () => {
            const seen = [];

            function propsHashFunction(pathname, pageContext, props) {
                seen.push({ pathname, pageContext, props });
                return 'CONSTANT';
            }

            const alice = await keyForProps({ viewer: 'alice' }, { propsHashFunction });
            const bob = await keyForProps({ viewer: 'bob' }, { propsHashFunction });

            assertEqual(alice, bob);
            assertEqual('/', seen[0].pathname);
            assertEqual('alice', seen[0].props.viewer);
            assertEqual('Home', seen[0].pageContext.page.title);
        });
    });

    describe('renderPage() template cache', ({ it }) => {

        it('re-reads the shared bundles on every render when the cache is off', async () => {
            const { service, snapshot } = makeSubject(makeDefaultSpec());

            await renderTwice(service);

            assertEqual(2, snapshot.callsTo('getGlobalTemplatePartials').length);
            assertEqual(2, snapshot.callsTo('getBaseTemplates').length);
        });

        it('reads the shared bundles once when the cache is on', async () => {
            const { service, snapshot } = makeSubject(makeDefaultSpec(), {
                serviceOptions: { useTemplateCache: true },
            });

            await renderTwice(service);

            assertEqual(1, snapshot.callsTo('getGlobalTemplatePartials').length);
            assertEqual(1, snapshot.callsTo('getBaseTemplates').length);
        });

        it('re-reads a bundle whose content hash changed', async () => {
            const service = makeSubject(makeDefaultSpec(), {
                serviceOptions: { useTemplateCache: true },
            }).service;

            // A second snapshot standing in for a later publication. The service
            // holds the compiled cache across both, keyed by content hash.
            const republished = makeContentSnapshot({
                ...makeDefaultSpec(),
                globalPartialsHash: 'global-partials-hash-2',
            });

            await renderWithSnapshot(service, makeContentSnapshot(makeDefaultSpec()));
            await renderWithSnapshot(service, republished);

            assertEqual(1, republished.callsTo('getGlobalTemplatePartials').length);
        });

        it('serves a compiled bundle from the cache when an older hash comes back', async () => {
            // A request pinned to an older snapshot must still find its compiled
            // templates after a newer bundle has been published.
            const service = makeSubject(makeDefaultSpec(), {
                serviceOptions: { useTemplateCache: true },
            }).service;

            await renderWithSnapshot(service, makeContentSnapshot(makeDefaultSpec()));
            await renderWithSnapshot(service, makeContentSnapshot({
                ...makeDefaultSpec(),
                globalPartialsHash: 'global-partials-hash-2',
            }));

            const original = makeContentSnapshot(makeDefaultSpec());
            await renderWithSnapshot(service, original);

            assertEqual(0, original.callsTo('getGlobalTemplatePartials').length);
        });

        it('evicts the least recently used bundle generation', async () => {
            // Only a handful of generations are retained; the fifth publication
            // pushes the first back out of the cache.
            const service = makeSubject(makeDefaultSpec(), {
                serviceOptions: { useTemplateCache: true },
            }).service;

            for (let i = 1; i <= 5; i += 1) {
                await renderWithSnapshot(service, makeContentSnapshot({
                    ...makeDefaultSpec(),
                    globalPartialsHash: `global-partials-hash-${ i }`,
                }));
            }

            const first = makeContentSnapshot(makeDefaultSpec());
            await renderWithSnapshot(service, first);

            assertEqual(1, first.callsTo('getGlobalTemplatePartials').length);
        });
    });

    // CONT-13: compiled templates are cached by hash. The per-page caches are
    // keyed by pathname and content hash, never by source, so these tests serve
    // a different source under one hash to see whether a render compiled it.
    describe('renderPage() per-page template cache (CONT-13)', ({ it }) => {

        function makePageSpec(page) {
            const spec = makeDefaultSpec();
            spec.pages['/'] = {
                pageData: [{ page: { title: 'Home' } }],
                ...page,
            };
            return spec;
        }

        async function renderBody(service, page) {
            const contentAddressableStore = makeContentAddressableStore(makeContentSnapshot(makePageSpec(page)));

            service.initialize({ contentAddressableStore });

            const result = await service.renderPage(CONTEXT, {
                skipBaseRender: true,
                props: {},
                url: makeRequest().url,
            });

            return result.hypertext;
        }

        function makeService(useTemplateCache) {
            return new HyperviewService({ logger: makeLogger(), useTemplateCache });
        }

        it('compiles a page template once per pathname and hash', async () => {
            const service = makeService(true);

            const first = await renderBody(service, { templateHash: 'template-1', template: '<p>one</p>' });
            const second = await renderBody(service, { templateHash: 'template-1', template: '<p>not compiled</p>' });

            assertEqual('<p>one</p>', first);
            assertEqual('<p>one</p>', second);
        });

        it('compiles a page template again when its hash changes', async () => {
            const service = makeService(true);

            await renderBody(service, { templateHash: 'template-1', template: '<p>one</p>' });
            const changed = await renderBody(service, { templateHash: 'template-2', template: '<p>two</p>' });

            assertEqual('<p>two</p>', changed);
        });

        it('reuses a compiled page template when an older hash comes back', async () => {
            const service = makeService(true);

            await renderBody(service, { templateHash: 'template-1', template: '<p>one</p>' });
            await renderBody(service, { templateHash: 'template-2', template: '<p>two</p>' });
            const older = await renderBody(service, { templateHash: 'template-1', template: '<p>not compiled</p>' });

            assertEqual('<p>one</p>', older);
        });

        it('compiles a page template on every render when the cache is off', async () => {
            const service = makeService(false);

            await renderBody(service, { templateHash: 'template-1', template: '<p>one</p>' });
            const second = await renderBody(service, { templateHash: 'template-1', template: '<p>compiled again</p>' });

            assertEqual('<p>compiled again</p>', second);
        });

        function makePartialsPage(partialsHash, source) {
            return {
                template: '{{> byline }}',
                templateHash: `template-for-${ source }`,
                partialsHash,
                partials: [{ id: 'byline', source }],
            };
        }

        it('compiles a page partials bundle once per pathname and hash', async () => {
            const service = makeService(true);

            const first = await renderBody(service, makePartialsPage('partials-1', '<p>one</p>'));
            const second = await renderBody(service, makePartialsPage('partials-1', '<p>not compiled</p>'));

            assertEqual('<p>one</p>', first);
            assertEqual('<p>one</p>', second);
        });

        it('compiles a page partials bundle again when its hash changes', async () => {
            const service = makeService(true);

            await renderBody(service, makePartialsPage('partials-1', '<p>one</p>'));
            const changed = await renderBody(service, makePartialsPage('partials-2', '<p>two</p>'));

            assertEqual('<p>two</p>', changed);
        });

        it('reuses a compiled page partials bundle when an older hash comes back', async () => {
            const service = makeService(true);

            await renderBody(service, makePartialsPage('partials-1', '<p>one</p>'));
            await renderBody(service, makePartialsPage('partials-2', '<p>two</p>'));
            const older = await renderBody(service, makePartialsPage('partials-1', '<p>not compiled</p>'));

            assertEqual('<p>one</p>', older);
        });

        it('compiles a page partials bundle on every render when the cache is off', async () => {
            const service = makeService(false);

            await renderBody(service, makePartialsPage('partials-1', '<p>one</p>'));
            const second = await renderBody(service, makePartialsPage('partials-1', '<p>compiled again</p>'));

            assertEqual('<p>compiled again</p>', second);
        });
    });

    // CORE-6: the KV store holds only the rendered-page cache, so Hyperview
    // renders without one while the page cache is off.
    describe('renderPage() without a KV store (CORE-6)', ({ it }) => {

        async function render(options, href, subjectOptions) {
            const { service } = makeSubject(makeDefaultSpec(), {
                withoutKvStore: true,
                ...subjectOptions,
            });

            return await service.renderPage(CONTEXT, {
                ...options,
                props: {},
                url: makeRequest(href).url,
            });
        }

        it('renders a full page', async () => {
            const result = await render(makeFullPageOptions());

            assertEqual(
                '<html><body><main><p>Home</p><footer>Home</footer></main></body></html>',
                result.hypertext,
            );
        });

        it('renders a page template without its base template', async () => {
            const result = await render({ skipBaseRender: true });

            assertEqual('<main><p>Home</p><footer>Home</footer></main>', result.hypertext);
        });

        it('renders a page partial', async () => {
            const result = await render({ partial: 'byline' });

            assertEqual('<p>Home</p>', result.hypertext);
        });

        it('answers the .json representation', async () => {
            const result = await render(
                makeFullPageOptions(),
                'https://www.example.com/index.json',
                { serviceOptions: { allowJsonResponse: true } },
            );

            assertEqual('page-context', result.type);
            assertEqual('Home', result.pageContext.page.title);
        });

        it('refuses a render that asks for the page cache, before any content read', async () => {
            const { service, snapshot, contentAddressableStore } = makeSubject(makeDefaultSpec(), {
                withoutKvStore: true,
            });

            const caught = await catchAsyncError(() => service.renderPage(CONTEXT, {
                ...makeFullPageOptions(),
                usePageCache: true,
                props: {},
                url: makeRequest().url,
            }));

            assert(caught, 'expected an error to be thrown');
            assertEqual('AssertionError', caught.name);
            assertMatches('usePageCache', caught.message);
            assertMatches('page cache', caught.message);
            assertMatches('key-value store', caught.message);

            // The snapshot has to be opened first: content supplied for the
            // request turns the page cache off. Nothing is read from it.
            assertEqual(1, contentAddressableStore.openSnapshotCalls.length);
            assertEqual(0, snapshot.calls.length);
            assertEqual(0, snapshot.listStaticAssetsCalls);
        });
    });

    // R10 and STU-16: a render from content supplied for the request (a
    // working tree or a draft) never enters the page cache, and a page the
    // compiler found problems in is refused instead of rendered.
    describe('renderPage() from supplied content', ({ it }) => {

        function makeSuppliedContent(problems) {
            const { pages = {}, baseTemplates = {} } = problems ?? {};

            return {
                getPageProblems: (pathname) => pages[pathname] ?? [],
                getBaseTemplateProblems: (id) => baseTemplates[id] ?? [],
            };
        }

        function makeSuppliedSpec(problems) {
            const spec = makeDefaultSpec();
            spec.pages['/about'] = {
                pageData: [{ page: { title: 'About' } }],
                template: '<main>About</main>',
                partials: [ { id: 'byline', source: '<p>About</p>' } ],
            };
            spec.suppliedContent = makeSuppliedContent(problems);
            return spec;
        }

        function makeProblem(filepath) {
            return { code: 'template-syntax-error', message: `Bad template in ${ filepath }`, filepath };
        }

        function render(service, options, href) {
            return service.renderPage(CONTEXT, {
                props: {},
                url: makeRequest(href).url,
                ...options,
            });
        }

        const RENDER_MODES = [
            { name: 'full page', options: { baseTemplateId: 'main' } },
            { name: 'page template', options: { skipBaseRender: true } },
            { name: 'partial', options: { partial: 'byline' } },
            { name: '.json', options: { baseTemplateId: 'main', allowJsonResponse: true }, href: 'https://www.example.com/index.json' },
        ];

        it('neither reads nor writes the page cache when it is on by default', async () => {
            const { service, kvStore } = makeSubject(makeSuppliedSpec(), {
                serviceOptions: { usePageCache: true },
            });

            const first = await render(service, makeFullPageOptions());
            const second = await render(service, makeFullPageOptions());

            assertEqual(0, kvStore.gets.length);
            assertEqual(0, kvStore.puts.length);
            assertEqual(
                '<html><body><main><p>Home</p><footer>Home</footer></main></body></html>',
                first.hypertext,
            );
            assertEqual(first.hypertext, second.hypertext);
        });

        it('neither reads nor writes the page cache when the call turns it on', async () => {
            const { service, kvStore } = makeSubject(makeSuppliedSpec());

            for (const { options } of RENDER_MODES.slice(0, 3)) {
                const result = await render(service, { ...options, usePageCache: true });
                assertEqual('hypertext', result.type);
            }

            assertEqual(0, kvStore.gets.length);
            assertEqual(0, kvStore.puts.length);
        });

        it('serves a cached page to nobody: a seeded cache entry is not read', async () => {
            // Every key is seeded with the same poison, so any read would show.
            const { service, kvStore } = makeSubject(makeSuppliedSpec(), {
                serviceOptions: { usePageCache: true },
            });
            kvStore.get = async () => 'STALE';

            const result = await render(service, makeFullPageOptions());

            assertNotEqual('STALE', result.hypertext);
        });

        it('renders with no KV store at all, even when the call asks for the page cache', async () => {
            const { service } = makeSubject(makeSuppliedSpec(), { withoutKvStore: true });

            const result = await render(service, makeFullPageOptions({ usePageCache: true }));

            assertEqual(
                '<html><body><main><p>Home</p><footer>Home</footer></main></body></html>',
                result.hypertext,
            );
        });

        it('refuses a page with problems before any page read, in every render mode', async () => {
            const problem = makeProblem('pages/page.html');

            for (const { name, options, href } of RENDER_MODES) {
                const { service, snapshot } = makeSubject(makeSuppliedSpec({ pages: { '/': [ problem ] } }));

                const caught = await catchAsyncError(() => render(service, options, href));

                assert(caught, `expected the ${ name } render to throw`);
                assertEqual('OperationalError', caught.name, name);
                assertEqual('ContentProblems', caught.code, name);
                assertEqual(500, caught.httpStatusCode, name);
                assertEqual(true, caught.expected, name);
                assertEqual('/', caught.pathname, name);
                assertEqual(1, caught.problems.length, name);
                assertEqual(problem, caught.problems[0], name);
                assertEqual(0, snapshot.calls.length, `${ name }: no content read`);
                assertEqual(0, snapshot.listStaticAssetsCalls, `${ name }: no asset listing`);
            }
        });

        it('names the page and the count in the message, never file content', async () => {
            const { service } = makeSubject(makeSuppliedSpec({
                pages: { '/': [ makeProblem('pages/page.html'), makeProblem('pages/byline.html') ] },
            }));

            const caught = await catchAsyncError(() => render(service, makeFullPageOptions()));

            assertMatches('"/"', caught.message);
            assertMatches('2 problem', caught.message);
            assertNotMatches('Bad template', caught.message);
            assertNotMatches('pages/page.html', caught.message);
        });

        it('refuses a page whose metadata is missing instead of answering not found', async () => {
            // A malformed page.json leaves the page with no metadata object.
            const { service } = makeSubject(makeSuppliedSpec({
                pages: { '/broken': [ makeProblem('pages/broken/page.json') ] },
            }));

            const caught = await catchAsyncError(() => {
                return render(service, makeFullPageOptions(), 'https://www.example.com/broken');
            });

            assertEqual('ContentProblems', caught.code);
            assertEqual('/broken', caught.pathname);
        });

        it('renders a page without problems from the same supplied content', async () => {
            const { service } = makeSubject(makeSuppliedSpec({
                pages: { '/': [ makeProblem('pages/page.html') ] },
            }));

            for (const { name, options, href } of RENDER_MODES) {
                const result = await render(
                    service,
                    options,
                    href ? 'https://www.example.com/about.json' : 'https://www.example.com/about',
                );

                assert(result.hypertext || result.pageContext, name);
            }
        });

        it('refuses a full-page render whose base template has problems', async () => {
            const problem = makeProblem('templates/base/main.html');
            const { service, snapshot } = makeSubject(makeSuppliedSpec({ baseTemplates: { main: [ problem ] } }));

            const caught = await catchAsyncError(() => render(service, makeFullPageOptions()));

            assertEqual('ContentProblems', caught.code);
            assertEqual(problem, caught.problems[0]);
            assertEqual(0, snapshot.calls.length);
        });

        it('lets a base template\'s problems block no render that reads no base template', async () => {
            const { service } = makeSubject(makeSuppliedSpec({
                baseTemplates: { main: [ makeProblem('templates/base/main.html') ] },
            }));

            const pageTemplate = await render(service, { skipBaseRender: true });
            const partial = await render(service, { partial: 'byline' });
            const json = await render(
                service,
                { baseTemplateId: 'main', allowJsonResponse: true },
                'https://www.example.com/index.json',
            );

            assertEqual('<main><p>Home</p><footer>Home</footer></main>', pageTemplate.hypertext);
            assertEqual('<p>Home</p>', partial.hypertext);
            assertEqual('page-context', json.type);
        });

        it('lists the page\'s problems first, and a shared problem once', async () => {
            const page = makeProblem('pages/page.html');
            const shared = makeProblem('templates/partials/footer.html');
            const base = makeProblem('templates/base/main.html');
            const { service } = makeSubject(makeSuppliedSpec({
                pages: { '/': [ page, shared ] },
                baseTemplates: { main: [ base, shared ] },
            }));

            const caught = await catchAsyncError(() => render(service, makeFullPageOptions()));

            assertEqual(3, caught.problems.length);
            assertEqual(page, caught.problems[0]);
            assertEqual(shared, caught.problems[1]);
            assertEqual(base, caught.problems[2]);
        });

        it('keeps the page cache for a snapshot of a Release', async () => {
            const spec = makeSuppliedSpec();
            spec.suppliedContent = null;
            const { service, kvStore } = makeSubject(spec, { serviceOptions: { usePageCache: true } });

            await render(service, makeFullPageOptions());

            assertEqual(1, kvStore.gets.length);
            assertEqual(1, kvStore.puts.length);
        });
    });

    describe('renderPage() malformed bundles', ({ it }) => {

        it('names the pathname when the global partial bundle is not an Array', async () => {
            const spec = makeDefaultSpec();
            spec.globalPartials = { byline: '<p>Nope</p>' };

            const caught = await catchAsyncError(() => {
                return renderSpec(spec);
            });

            assert(caught, 'expected an error to be thrown');
            assertEqual('AssertionError', caught.name);
            assertMatches('/templates/partials.json', caught.message);
        });

        it('names the pathname when the base template bundle is not an Array', async () => {
            const spec = makeDefaultSpec();
            spec.baseTemplates = { main: '<html></html>' };

            const caught = await catchAsyncError(() => {
                return renderSpec(spec);
            });

            assert(caught, 'expected an error to be thrown');
            assertEqual('AssertionError', caught.name);
            assertMatches('/templates/base-templates.json', caught.message);
        });

        it('names the pathname when the page partial bundle is not an Array', async () => {
            const spec = makeDefaultSpec();
            spec.pages['/'].partials = { byline: '<p>Nope</p>' };

            const caught = await catchAsyncError(() => {
                return renderSpec(spec);
            });

            assert(caught, 'expected an error to be thrown');
            assertEqual('AssertionError', caught.name);
            assertMatches('partials.json', caught.message);
        });
    });

    describe('createMiniTemplate()', ({ it }) => {

        it('compiles and renders template source against a context', () => {
            const { service } = makeSubject(makeDefaultSpec());

            const template = service.createMiniTemplate('test.title', 'Hello {{ name }}');

            assertEqual('Hello Rakim', template({ name: 'Rakim' }));
        });

        it('makes the custom helpers available', () => {
            const { service } = makeSubject(makeDefaultSpec());

            const template = service.createMiniTemplate('test.title', '{{ truncate name 4 "..." }}');

            assertEqual('Eric...', template({ name: 'Eric B. & Rakim' }));
        });

        it('never expands a partial', () => {
            // The empty partial lookup means a partial tag in metadata resolves
            // nothing. Per the Mustache spec a missing partial renders as an empty
            // string, so this is silent rather than an error.
            const { service } = makeSubject(makeDefaultSpec());

            const template = service.createMiniTemplate('test.title', 'Hello [{{> byline }}]');

            assertEqual('Hello []', template({}));
        });
    });

    describe('registerTemplateHelper()', ({ it }) => {

        it('registers a helper for every page template layer', async () => {
            const spec = makeDefaultSpec();
            spec.pages['/'].pageData = [{ page: { title: { template: '{{ shout name }}' } }, name: 'home' }];
            spec.pages['/'].template = '<main>{{ shout page.title }}{{> byline }}{{> footer }}</main>';
            spec.pages['/'].partials = [
                { id: 'byline', source: '<p>{{ shout name }}</p>' },
            ];
            spec.globalPartials = [
                { id: 'footer', source: '<footer>{{ shout name }}</footer>' },
            ];
            spec.baseTemplates = [
                { id: 'main', source: '<html data-name="{{ shout name }}">{{{ body }}}</html>' },
            ];

            const { service } = makeSubject(spec);
            service.registerTemplateHelper('shout', (_context, _options, value) => {
                return String(value).toUpperCase();
            });
            const response = new ServerResponse();

            await renderPageToResponse(service,
                CONTEXT,
                makeRequest(),
                response,
                makeFullPageOptions(),
            );

            assertEqual(
                '<html data-name="HOME"><main>HOME<p>HOME</p><footer>HOME</footer></main></html>',
                response.body,
            );
        });

        it('replaces an existing helper and returns the service', () => {
            const { service } = makeSubject(makeDefaultSpec());
            const returned = service.registerTemplateHelper('truncate', () => 'replacement');

            const template = service.createMiniTemplate('test.title', '{{ truncate name 4 }}');

            assertEqual(service, returned);
            assertEqual('replacement', template({ name: 'Rakim' }));
        });

        it('keeps helper replacements isolated between service instances', () => {
            const { service: first } = makeSubject(makeDefaultSpec());
            const { service: second } = makeSubject(makeDefaultSpec());
            first.registerTemplateHelper('truncate', () => 'replacement');

            const firstTemplate = first.createMiniTemplate('first.title', '{{ truncate name 4 }}');
            const secondTemplate = second.createMiniTemplate('second.title', '{{ truncate name 4 }}');

            assertEqual('replacement', firstTemplate({ name: 'Rakim' }));
            assertEqual('Raki&hellip;', secondTemplate({ name: 'Rakim' }));
        });

        it('requires a non-empty helper name', () => {
            const { service } = makeSubject(makeDefaultSpec());
            let caught = null;

            try {
                service.registerTemplateHelper('', () => '');
            } catch (error) {
                caught = error;
            }

            assert(caught, 'expected an error to be thrown');
            assertEqual('AssertionError', caught.name);
            assertMatches('name', caught.message);
        });

        it('requires a helper function', () => {
            const { service } = makeSubject(makeDefaultSpec());
            let caught = null;

            try {
                service.registerTemplateHelper('invalid', {});
            } catch (error) {
                caught = error;
            }

            assert(caught, 'expected an error to be thrown');
            assertEqual('AssertionError', caught.name);
            assertMatches('function', caught.message);
        });
    });

    describe('reportTemplateHelperDifferences()', ({ it }) => {
        const BUILT_IN = [
            'each', 'if', 'unless', 'ifEqual', 'with', 'unescape', 'plusOne',
            'formatDate', 'markup', 'truncate', 'assetUrl',
        ];

        // A service whose child logger records each warning.
        function makeRecordingSubject() {
            const warnings = [];
            const noop = () => {};

            const child = {
                debug: noop,
                info: noop,
                error: noop,
                warn: (message, info) => warnings.push({ message, info }),
            };

            const service = new HyperviewService({ logger: { createChild: () => child } });

            return { service, warnings };
        }

        it('reports nothing and logs nothing when the names match', () => {
            const { service, warnings } = makeRecordingSubject();
            service.registerTemplateHelper('shout', () => '');

            const result = service.reportTemplateHelperDifferences([ 'shout', ...BUILT_IN ]);

            assertEqual(0, result.undeclared.length);
            assertEqual(0, result.unregistered.length);
            assertEqual(0, warnings.length);
        });

        it('ignores a name declared more than once', () => {
            const { service, warnings } = makeRecordingSubject();

            const result = service.reportTemplateHelperDifferences([ ...BUILT_IN, 'if', 'each' ]);

            assertEqual(0, result.unregistered.length);
            assertEqual(0, warnings.length);
        });

        it('reports helpers that are registered but not declared, sorted, in one warning', () => {
            const { service, warnings } = makeRecordingSubject();
            service.registerTemplateHelper('shout', () => '');
            service.registerTemplateHelper('Initials', () => '');

            const result = service.reportTemplateHelperDifferences(BUILT_IN);

            assertEqual('Initials,shout', result.undeclared.join(','));
            assertEqual(0, result.unregistered.length);
            assertEqual(1, warnings.length);
            assertMatches('registered but not declared', warnings[0].message);
            assertMatches('"templateHelpers"', warnings[0].message);
            assertMatches('app/app.json', warnings[0].message);
            assertEqual('Initials,shout', warnings[0].info.helpers.join(','));
        });

        it('reports helpers that are declared but not registered, sorted, in one warning', () => {
            const { service, warnings } = makeRecordingSubject();

            const result = service.reportTemplateHelperDifferences([ 'shout', ...BUILT_IN, 'Initials' ]);

            assertEqual(0, result.undeclared.length);
            assertEqual('Initials,shout', result.unregistered.join(','));
            assertEqual(1, warnings.length);
            assertMatches('declared but not registered', warnings[0].message);
            assertMatches('registerTemplateHelper()', warnings[0].message);
            assertEqual('Initials,shout', warnings[0].info.helpers.join(','));
        });

        it('logs one warning for each kind of difference and does not throw', () => {
            const { service, warnings } = makeRecordingSubject();
            service.registerTemplateHelper('shout', () => '');

            const result = service.reportTemplateHelperDifferences([ ...BUILT_IN, 'initials' ]);

            assertEqual('shout', result.undeclared.join(','));
            assertEqual('initials', result.unregistered.join(','));
            assertEqual(2, warnings.length);
            assertMatches('registered but not declared', warnings[0].message);
            assertMatches('declared but not registered', warnings[1].message);
        });

        it('counts a replaced built-in helper as declared', () => {
            const { service, warnings } = makeRecordingSubject();
            service.registerTemplateHelper('truncate', () => 'replacement');

            service.reportTemplateHelperDifferences(BUILT_IN);

            assertEqual(0, warnings.length);
        });

        it('requires an Array of strings', () => {
            const { service, warnings } = makeRecordingSubject();

            for (const value of [ undefined, null, 'each', { each: true }, [ 'each', 7 ] ]) {
                let caught = null;

                try {
                    service.reportTemplateHelperDifferences(value);
                } catch (error) {
                    caught = error;
                }

                assert(caught, 'expected an error to be thrown');
                assertEqual('AssertionError', caught.name);
                assertMatches('declaredNames', caught.message);
            }

            assertEqual(0, warnings.length);
        });
    });

    describe('initialize()', ({ it }) => {

        it('needs no kvStore while the page cache is off (CORE-6)', () => {
            const service = new HyperviewService({ logger: makeLogger() });

            service.initialize({ contentAddressableStore: {} });
        });

        it('requires a kvStore when the page cache is on by default (CORE-6)', () => {
            const service = new HyperviewService({ logger: makeLogger(), usePageCache: true });

            let caught = null;
            try {
                service.initialize({ contentAddressableStore: {} });
            } catch (error) {
                caught = error;
            }

            assert(caught, 'expected an error to be thrown');
            assertEqual('AssertionError', caught.name);
            assertMatches('HYPERVIEW.usePageCache', caught.message);
            assertMatches('page cache', caught.message);
            assertMatches('key-value store', caught.message);
        });

        it('requires a contentAddressableStore', () => {
            const service = new HyperviewService({ logger: makeLogger() });

            let caught = null;
            try {
                service.initialize({ kvStore: {} });
            } catch (error) {
                caught = error;
            }

            assert(caught, 'expected an error to be thrown');
            assertEqual('AssertionError', caught.name);
            assertMatches('contentAddressableStore', caught.message);
        });
    });
});


// Renders the default page once and returns the fixture, for tests which assert
// on what the render did rather than on what it produced.
async function renderDefaultPage(args) {
    const subject = makeSubject(makeDefaultSpec());

    await renderPageToResponse(subject.service,
        CONTEXT,
        makeRequest(args?.href),
        new ServerResponse(),
        makeFullPageOptions(),
    );

    return subject;
}

async function renderPageToResponse(service, context, request, response, options) {
    const result = await service.renderPage(context, {
        ...options,
        props: response.props,
        url: request.url,
    });

    if (result.type === 'hypertext') {
        return response.respondWithUtf8(response.status, result.hypertext);
    }

    return response.respondWithJSON(response.status, result.pageContext, { whiteSpace: 4 });
}

async function renderSpec(spec) {
    const { service } = makeSubject(spec);

    return await renderPageToResponse(service,
        CONTEXT,
        makeRequest(),
        new ServerResponse(),
        makeFullPageOptions(),
    );
}

async function renderTwice(service) {
    await renderPageToResponse(service,
        CONTEXT,
        makeRequest(),
        new ServerResponse(),
        makeFullPageOptions(),
    );
    await renderPageToResponse(service,
        CONTEXT,
        makeRequest(),
        new ServerResponse(),
        makeFullPageOptions(),
    );
}

// Drives one render against a specific snapshot, standing in for a request
// which resolved that publication.
async function renderWithSnapshot(service, snapshot) {
    const contentAddressableStore = makeContentAddressableStore(snapshot);

    service.initialize({
        contentAddressableStore,
        kvStore: makeKvStore(),
    });

    await renderPageToResponse(service,
        CONTEXT,
        makeRequest(),
        new ServerResponse(),
        makeFullPageOptions(),
    );
}
