import { isNonEmptyString } from '../vendor/kixx-assert/mod.js';


const COLUMN_GAP = '  ';
const CHAIN_SEPARATOR = ' -> ';


/**
 * Formats a route table as text lines: one heading per virtual host, then one
 * line per target, in the order the router matches them.
 *
 * ```
 * kixx-app  (hostname *)
 *   GET,HEAD  /assets/:hash/*pathname  fingerprinted-assets/serve-asset  staticAssetRequestHandler
 *   GET,HEAD  *                        catch-all/serve-content           staticAssetRequestHandler -> hyperviewPageHandler
 * ```
 *
 * A target's last column is what runs for a request, in order: the route's
 * inbound middleware, then the target's request handlers. Columns are padded
 * within a host, and a line is never wrapped: the lines are made to be
 * searched.
 * @param {Array<Object>} virtualHosts - What the project's `describeVirtualHosts()` returned
 * @returns {string[]} Lines, without line endings
 */
export function formatRoutes(virtualHosts) {
    const lines = [];

    for (const host of toArray(virtualHosts)) {
        if (lines.length > 0) {
            lines.push('');
        }

        lines.push(`${ host?.name }${ COLUMN_GAP }(${ describeMatch(host) })`);

        const rows = [];

        for (const route of toArray(host?.routes)) {
            for (const target of toArray(route?.targets)) {
                rows.push([
                    toArray(target?.methods).join(','),
                    String(route?.pattern),
                    String(target?.qualifiedName),
                    [ ...toArray(route?.inboundMiddleware), ...toArray(target?.requestHandlers) ].join(CHAIN_SEPARATOR),
                ]);
            }
        }

        if (rows.length === 0) {
            lines.push('  (no routes)');
            continue;
        }

        // Every column but the last is padded to its widest cell.
        const widths = [ 0, 1, 2 ].map((index) => Math.max(...rows.map((row) => row[index].length)));

        for (const row of rows) {
            const cells = row.map((cell, index) => (index < widths.length ? cell.padEnd(widths[index]) : cell));
            lines.push(`  ${ cells.join(COLUMN_GAP) }`.trimEnd());
        }
    }

    return lines;
}

function describeMatch(host) {
    if (isNonEmptyString(host?.hostname)) {
        return `hostname ${ host.hostname }`;
    }

    return `pattern ${ host?.pattern }`;
}

function toArray(value) {
    return Array.isArray(value) ? value : [];
}
