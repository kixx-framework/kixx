import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../lib/vendor/kixx-assert/mod.js';
import RoutesCommand from '../../commands/routes.js';
import { acceptsDirectory, requiresProject } from '../../lib/command-positionals.js';
import captureOutput from '../helpers/capture-output.js';


const DESCRIPTION = Object.freeze([
    {
        name: 'app',
        hostname: '*',
        pattern: null,
        routes: [
            {
                name: 'items',
                pattern: '/items',
                inboundMiddleware: [],
                outboundMiddleware: [],
                errorHandlers: [],
                targets: [
                    { name: 'get', qualifiedName: 'items/get', methods: [ 'GET' ], tags: [], requestHandlers: [ 'listItems' ], errorHandlers: [] },
                    { name: 'post', qualifiedName: 'items/post', methods: [ 'POST' ], tags: [], requestHandlers: [ 'createItem' ], errorHandlers: [] },
                ],
            },
        ],
    },
    {
        name: 'admin',
        hostname: 'admin.example.com',
        pattern: null,
        routes: [],
    },
]);

// What the loader resolves, recording what the describer was given.
function makeTooling(options) {
    const { specifications = [ { hostname: '*', routes: [] } ], describeVirtualHosts } = options ?? {};
    const calls = { loadVirtualHosts: 0, describeVirtualHosts: [] };

    const tooling = Object.freeze({
        tooling: {
            describeVirtualHosts(virtualHosts) {
                calls.describeVirtualHosts.push(virtualHosts);
                return describeVirtualHosts ? describeVirtualHosts() : DESCRIPTION;
            },
        },
        async loadVirtualHosts() {
            calls.loadVirtualHosts += 1;
            return specifications;
        },
        loadApplication() {
            throw new Error('routes called loadApplication()');
        },
        createProjectFileSystem() {
            throw new Error('routes reads no project file');
        },
        createFileSystemContentSource() {
            throw new Error('routes reads no content');
        },
    });

    return { tooling, calls };
}

async function catchRejection(promise) {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    return null;
}


describe('routes command', ({ it }) => {

    it('declares that it needs the project\'s tooling, and nothing else', () => {
        assertEqual(true, RoutesCommand.requiresTooling);
        assertEqual(true, requiresProject(RoutesCommand));
        assertEqual(true, acceptsDirectory(RoutesCommand));
        assertEqual(undefined, RoutesCommand.options);
        assertEqual(undefined, RoutesCommand.positionals);
        assertEqual(undefined, RoutesCommand.requiredConfig);
        assertEqual(undefined, RoutesCommand.requiredSecrets);
    });

    // The fake's loadApplication() throws, so this also shows it is never called.
    it('describes what loadVirtualHosts() resolved and returns exactly the description', async () => {
        const specifications = [ { hostname: '*', routes: [] } ];
        const { tooling, calls } = makeTooling({ specifications });
        const command = new RoutesCommand({ tooling, output: captureOutput() });

        const data = await command.run({}, {});

        assertEqual(1, calls.loadVirtualHosts);
        assertEqual(1, calls.describeVirtualHosts.length);
        assertEqual(specifications, calls.describeVirtualHosts[0]);
        assertEqual('virtualHosts', Object.keys(data).join(','));
        assertEqual(DESCRIPTION, data.virtualHosts);
    });

    it('names each host and writes one line per target', async () => {
        const { tooling } = makeTooling();
        const output = captureOutput();
        const command = new RoutesCommand({ tooling, output });

        await command.run({}, {});

        const text = output.chunks.join('');

        assertMatches(/^app {2}\(hostname \*\)\n/, text);
        assertMatches('\nadmin  (hostname admin.example.com)\n', text);
        assertMatches('\n  GET   /items  items/get   listItems\n', text);
        assertMatches('\n  POST  /items  items/post  createItem\n', text);
        assertEqual(2, text.split('\n').filter((line) => /^ {2}[A-Z]/.test(line)).length);
        assert(text.endsWith('\n'), 'ends with a line ending');
    });

    it('lets the describer\'s error through and writes nothing', async () => {
        // Shaped like core's class, which the devkit never imports.
        const failure = new Error('route.pattern must be a non-empty string');
        failure.name = 'ValidationError';

        const { tooling } = makeTooling({
            describeVirtualHosts() {
                throw failure;
            },
        });

        const output = captureOutput();
        const command = new RoutesCommand({ tooling, output });

        assertEqual(failure, await catchRejection(command.run({}, {})));
        assertEqual(0, output.chunks.length);
    });
});
