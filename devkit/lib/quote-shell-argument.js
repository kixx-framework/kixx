/**
 * Quotes values in the commands the CLI prints for a person to paste.
 * @module quote-shell-argument
 */

/**
 * Quotes a value for a POSIX shell. A value of only safe characters is left
 * as it is. "~" is safe, and "=" too, except at the start, where a shell may
 * replace it.
 * @param {string} value
 * @returns {string}
 */
export function quoteShellArgument(value) {
    if (/^[\w@%+:,./-][\w@%+=:,./~-]*$/.test(value)) {
        return value;
    }

    return `'${ value.replaceAll('\'', '\'\\\'\'') }'`;
}

/**
 * Writes a string option and its value for a POSIX shell, so that this CLI
 * reads the same value back. A value that starts with "-" is joined to the
 * option, because after a space it would be read as another option.
 * @param {string} option - Such as `--name`
 * @param {string} value
 * @returns {string}
 */
export function formatShellOption(option, value) {
    return `${ option }${ value.startsWith('-') ? '=' : ' ' }${ quoteShellArgument(value) }`;
}
