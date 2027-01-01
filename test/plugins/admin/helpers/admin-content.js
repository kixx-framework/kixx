// Shared setup for the tests of the admin plugin's pages, templates, and
// assets. Not a test file.
//
// Compiles the plugin's real content beside the 2027 Theme's, as a project
// that installed the plugin does, and renders pages from the result.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import Logger from '../../../../kixx/logger/logger.js';
import HyperviewService from '../../../../kixx/hyperview/hyperview-service.js';
import ContentAddressableStore from '../../../../kixx/content-addressable-store/content-addressable-store.js';
import {
    compileContent,
    createCompiledContent,
    createMemoryContentSource,
} from '../../../../kixx/content-compiler/mod.js';
import { createFileSystemContentSource } from '../../../../kixx/adapters/node/content-compiler/lib/file-system-content-source.js';
import { readAdminManifest } from './admin-manifest.js';


const REPOSITORY_DIRECTORY = fileURLToPath(new URL('../../../../', import.meta.url));
const THEME_DIRECTORY = 'themes/2027';
const THEME_CONTENT_DIRECTORIES = [ 'pages', 'templates', 'static-assets', 'public' ];

// Elements with no closing tag.
const VOID_ELEMENTS = new Set([ 'input', 'link', 'meta', 'br', 'hr', 'img' ]);


async function readDirectory(directory, outputDirectory) {
    const source = createFileSystemContentSource(REPOSITORY_DIRECTORY);
    const { entries } = await source.listFiles(directory);
    const files = {};

    for (const entry of entries) {
        files[`${ outputDirectory }/${ entry.path }`] = new Uint8Array(
            await source.readFile(`${ directory }/${ entry.path }`),
        );
    }

    return files;
}

/**
 * @returns {Object} The plugin's content directories, as the generator records them
 */
export function getAdminContentRoot() {
    const root = { plugin: 'admin' };

    for (const [ key, directory ] of Object.entries(readAdminManifest().content)) {
        root[key] = directory.replace('./', 'plugins/admin/');
    }

    return root;
}

/**
 * @returns {Promise<Object<string, Uint8Array>>} The plugin's content files, by path from a project's root
 */
export async function readAdminContent() {
    const { plugin: _plugin, ...directories } = getAdminContentRoot();
    const files = {};

    for (const directory of Object.values(directories)) {
        Object.assign(files, await readDirectory(directory, directory));
    }

    return files;
}

/**
 * @returns {Promise<Object<string, Uint8Array>>} The theme's content files, by their path in a project that uses it
 */
export async function readThemeContent() {
    const files = {};

    for (const directory of THEME_CONTENT_DIRECTORIES) {
        Object.assign(files, await readDirectory(`${ THEME_DIRECTORY }/${ directory }`, directory));
    }

    return files;
}

/**
 * Compiles content with the plugin installed, and core's template helpers.
 * @param {Object<string, (string|Uint8Array)>} files
 * @param {Object[]} [otherContentRoots] - Content directories of other installed plugins
 * @returns {Promise<Object>} What compileContent() resolves
 */
export function compileFiles(files, otherContentRoots = []) {
    const coreManifest = JSON.parse(
        fs.readFileSync(new URL('../../../../kixx/plugin.json', import.meta.url), 'utf8'),
    );

    return compileContent({
        source: createMemoryContentSource(files),
        pluginContentRoots: [ getAdminContentRoot(), ...otherContentRoots ],
        templateHelpers: coreManifest.templateHelpers,
    });
}

// Compiled once: no test changes it.
let compiledSiteContent = null;

async function compileSiteContent(added) {
    const compilation = await compileFiles({
        ...await readThemeContent(),
        ...await readAdminContent(),
        ...added?.files ?? {},
    }, added?.contentRoots);

    return createCompiledContent(compilation);
}

/**
 * Serves the plugin's content beside the theme's.
 * @param {Object} [options]
 * @param {Logger} [options.logger] - Logger of the service and its store; logs nothing by default
 * @param {boolean} [options.allowJsonResponse] - Serve a page's context as JSON, as HYPERVIEW.allowJsonResponse does
 * @param {{ files: Object<string, string>, contentRoots: Object[] }} [options.addedContent] - Content of
 *   another installed plugin, or of the project: files by path from the project's root
 * @returns {Promise<{ service: HyperviewService, supplyContent: function(Object): void, render: function(string, string, Object): Promise<string>, readContext: function(string, string): Promise<Object> }>}
 *   `service` is the service itself, `supplyContent(context)` lets it render for another context,
 *   `render(pathname, baseTemplateId, props)` resolves a whole page's HTML, and
 *   `readContext(pathname, baseTemplateId)` the data its templates see
 */
export async function createContentRenderer(options) {
    const logger = options?.logger ?? new Logger({ name: 'Test', level: 'NONE' });

    compiledSiteContent ??= compileSiteContent();
    const content = await (options?.addedContent ? compileSiteContent(options.addedContent) : compiledSiteContent);

    const context = { logger };

    const store = new ContentAddressableStore();
    store.initialize({ logger, contentStore: {} });
    store.supplyContent(context, content);

    const service = new HyperviewService({ logger, allowJsonResponse: options?.allowJsonResponse });
    service.initialize({ contentAddressableStore: store });

    return {
        service,
        supplyContent: (requestContext) => store.supplyContent(requestContext, content),
        async render(pathname, baseTemplateId, props) {
            const { hypertext } = await service.renderPage(context, {
                url: new URL(pathname, 'https://www.example.com'),
                props: props ?? {},
                baseTemplateId,
            });
            return hypertext;
        },
        async readContext(pathname, baseTemplateId) {
            const { pageContext } = await service.renderPage(context, {
                url: new URL(`${ pathname }.json`, 'https://www.example.com'),
                props: {},
                baseTemplateId,
                allowJsonResponse: true,
            });
            return pageContext;
        },
    };
}

/**
 * Lists the opening tags of an element's children.
 * @param {string} html
 * @param {string} openingTag - The element's own opening tag, exactly as rendered
 * @returns {string[]}
 */
export function listChildTags(html, openingTag) {
    const start = html.indexOf(openingTag);

    if (start === -1) {
        throw new Error(`not in the page: ${ openingTag }`);
    }

    const children = [];
    let depth = 0;

    for (const [ tag, slash, name ] of html.slice(start + openingTag.length).matchAll(/<(\/?)([a-z][a-z0-9]*)[^>]*>/g)) {
        if (slash) {
            if (depth === 0) {
                return children;
            }
            depth -= 1;
        } else {
            if (depth === 0) {
                children.push(tag);
            }
            if (!VOID_ELEMENTS.has(name)) {
                depth += 1;
            }
        }
    }

    throw new Error(`never closed: ${ openingTag }`);
}
