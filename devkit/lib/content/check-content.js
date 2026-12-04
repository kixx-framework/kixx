/**
 * The content check behind `kixx-dev check`: compiles the working tree's
 * content with the project's own compiler and reports what it found.
 * @module check-content
 */

import UsageError from '../usage-error.js';
import { formatProblems } from './format-problems.js';
import { isNonEmptyString, isObjectNotNull } from '../vendor/kixx-assert/mod.js';


/**
 * @typedef {Object} ContentCheckReport
 * @property {number} problemCount - The length of `problems`
 * @property {Array<Object>} problems - Every problem, each as the compiler made it
 * @property {Array<{pathname: string, problems: Array<Object>}>} pages - Every page, sorted by pathname, each with its problems
 * @property {string[]} unmatchedFiles - Files in a content directory that no content rule matched; information only
 */

/**
 * Thrown when the content check found a problem. It exits 10, and carries the
 * whole report as `data` so the `--json` envelope returns it beside the error.
 */
export class ContentCheckFailedError extends UsageError {
    static code = 'ContentCheckFailed';

    /**
     * @param {ContentCheckReport} report
     */
    constructor(report) {
        super(
            `Content check failed: ${ countOf(report.problemCount, 'problem') }. `
            + `Fix ${ report.problemCount === 1 ? 'it' : 'them' } and run "kixx-dev check" again.`,
        );

        this.problems = report.problems;
        this.data = report;
    }
}

/**
 * Compiles the project's working-tree content and builds the report. It
 * loads no app code and writes nothing.
 * @param {Object} args
 * @param {string} args.projectDirectory - Absolute path of the project
 * @param {Object} args.tooling - What the loader resolved: `{ tooling, createProjectFileSystem, createFileSystemContentSource }`
 * @returns {Promise<ContentCheckReport>} Plain data, safe to serialize as JSON
 * @throws {Error} The compiler's `ValidationError` for an invalid manifest
 */
export async function checkContent(args) {
    const { projectDirectory } = args;
    const { tooling, createProjectFileSystem, createFileSystemContentSource } = args.tooling;

    const compilation = await tooling.compileProjectContent({
        fileSystem: createProjectFileSystem(projectDirectory),
        source: createFileSystemContentSource(projectDirectory),
    });

    return buildCheckReport(compilation);
}

/**
 * Builds the report from a compilation the caller already has, so a command
 * that compiles for another reason reports problems as `check` does without
 * compiling twice.
 * @param {Object} compilation - What the project's `compileProjectContent()` resolved
 * @returns {ContentCheckReport} Plain data, safe to serialize as JSON
 */
export function buildCheckReport(compilation) {
    const { report, graph } = compilation ?? {};

    const problems = copy(toArray(report?.problems));

    // Every page the compiler found, then any page that only the report
    // names, so a page whose problem kept it out of the graph is still listed.
    const problemsByPathname = new Map();

    for (const page of toArray(graph?.pages)) {
        if (isNonEmptyString(page?.pathname)) {
            problemsByPathname.set(page.pathname, []);
        }
    }

    for (const page of toArray(report?.pages)) {
        if (isNonEmptyString(page?.pathname)) {
            problemsByPathname.set(page.pathname, copy(toArray(page.problems)));
        }
    }

    const pages = Array.from(problemsByPathname.keys())
        .sort(compareStrings)
        .map((pathname) => ({ pathname, problems: problemsByPathname.get(pathname) }));

    return {
        problemCount: problems.length,
        problems,
        pages,
        unmatchedFiles: toArray(report?.unmatchedFiles).filter(isNonEmptyString),
    };
}

/**
 * Formats a report as text lines: the pages, the unmatched files, the
 * problems grouped by file, and one summary line. The problems come last so
 * they are what a terminal shows.
 * @param {ContentCheckReport} report
 * @returns {string[]} Lines, without line endings
 */
export function formatCheckReport(report) {
    const { problemCount, problems, pages, unmatchedFiles } = report;
    const lines = [];

    lines.push(pages.length === 0 ? 'No pages.' : `${ countOf(pages.length, 'page') }:`);

    for (const page of pages) {
        const note = page.problems.length > 0 ? `  (${ countOf(page.problems.length, 'problem') })` : '';
        lines.push(`  ${ page.pathname }${ note }`);
    }

    if (unmatchedFiles.length > 0) {
        const verb = unmatchedFiles.length === 1 ? 'matches' : 'match';

        lines.push('');
        lines.push(`${ countOf(unmatchedFiles.length, 'file') } ${ verb } no content rule (information, not a problem):`);

        for (const filepath of unmatchedFiles) {
            lines.push(`  ${ filepath }`);
        }
    }

    if (problemCount > 0) {
        lines.push('');
        lines.push(...formatProblems(problems));
    }

    lines.push('');
    lines.push(problemCount === 0 ? 'No problems found.' : `${ countOf(problemCount, 'problem') } found.`);

    return lines;
}

function countOf(count, noun) {
    return `${ count } ${ noun }${ count === 1 ? '' : 's' }`;
}

function toArray(value) {
    return Array.isArray(value) ? value : [];
}

// A JSON-safe copy: the report is the project's data, handed on as plain data.
function copy(problems) {
    return JSON.parse(JSON.stringify(problems.filter(isObjectNotNull)));
}

function compareStrings(a, b) {
    if (a === b) {
        return 0;
    }

    return a < b ? -1 : 1;
}
