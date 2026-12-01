// kixx-dev's global flags (lib/run-cli.js GLOBAL_FLAGS). Each works anywhere
// on the command line, and with any of them `new` scaffolds nothing, or
// prints a JSON envelope that must stay the whole of stdout.
const QUIET_FLAGS = [ '--json', '--help', '-h', '--version', '-v' ];


/**
 * The text create-kixx prints after `kixx-dev new` succeeds: the command
 * that installs the kixx-dev which just wrote the project, so the user can
 * run the "Next" step, `kixx-dev dev`.
 *
 * Arguments after a bare `--` are scanned too. kixx-dev reads them as
 * positionals, but staying silent then is harmless.
 *
 * @param {Object} options
 * @param {string[]} options.argv - The arguments create-kixx was given
 * @param {number} options.exitCode - What `kixx-dev new` resolved
 * @param {string} options.version - create-kixx's version, which equals its exact kixx-dev pin
 * @returns {string|null} The hint, or null to print nothing
 */
export function installHint({ argv, exitCode, version }) {
    if (exitCode !== 0) {
        return null;
    }

    if (argv.some((token) => QUIET_FLAGS.includes(token))) {
        return null;
    }

    return `\nTo run kixx-dev dev, install the kixx-dev command:\n  npm install -g kixx-dev@${ version }\n`;
}
