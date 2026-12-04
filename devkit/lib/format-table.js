/**
 * Formats rows of cells as aligned columns, two spaces apart, with no
 * trailing spaces. The output is machine-shaped: it is never wrapped.
 * @param {string[][]} rows - The header row first; every row has as many cells
 * @returns {string} One line per row, each ending with a newline
 */
export default function formatTable(rows) {
    const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));

    const lines = rows.map((row) => {
        return row.map((cell, column) => cell.padEnd(widths[column])).join('  ').trimEnd();
    });

    return `${ lines.join('\n') }\n`;
}
