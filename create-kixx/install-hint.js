// kixx-dev's global flags (lib/run-cli.js GLOBAL_FLAGS). Each works anywhere
// on the command line, and with any of them `new` scaffolds nothing, or
// prints a JSON envelope that must stay the whole of stdout.
const QUIET_FLAGS = [ '--json', '--help', '-h', '--version', '-v' ];

// The string options of `new` (devkit/commands/new.js). Their value is never
// a global flag, as in `--repository --json`. A conformance test keeps this
// list equal to the command's.
export const NEW_STRING_OPTIONS = Object.freeze([ '--preset', '--theme', '--targets', '--repository' ]);


/**
 * The text create-kixx prints after `kixx-dev new` succeeds: the command
 * that installs the kixx-dev which just wrote the project, so the user can
 * run the "Next" step, `kixx-dev dev`.
 *
 * Reads the command line the way kixx-dev's run-cli does: arguments after a
 * bare `--` are positionals, and so is the value of a string option.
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

    if (hasQuietFlag(argv)) {
        return null;
    }

    return `\nTo run kixx-dev dev, install the kixx-dev command:\n  npm install -g kixx-dev@${ version }\n`;
}

function hasQuietFlag(argv) {
    for (let i = 0; i < argv.length; i += 1) {
        const token = argv[i];

        if (token === '--') {
            return false;
        }

        if (NEW_STRING_OPTIONS.includes(token) && i + 1 < argv.length) {
            i += 1;
        } else if (QUIET_FLAGS.includes(token)) {
            return true;
        }
    }

    return false;
}
