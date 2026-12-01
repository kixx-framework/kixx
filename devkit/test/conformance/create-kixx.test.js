import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, isNonEmptyString } from '../../lib/vendor/kixx-assert/mod.js';
import denoManifest from '../../deno.json' with { type: 'json' };
// Conformance tests may read the rest of the repository. create-kixx lives
// beside the devkit, at the repository root (OP2, RC1).
import manifest from '../../../create-kixx/package.json' with { type: 'json' };
import { installHint, NEW_STRING_OPTIONS } from '../../../create-kixx/install-hint.js';
import NewCommand from '../../commands/new.js';


const REPOSITORY_DIRECTORY = fileURLToPath(new URL('../../../', import.meta.url));
const DEVKIT_DIRECTORY = path.join(REPOSITORY_DIRECTORY, 'devkit');
const PACKAGE_DIRECTORY = path.join(REPOSITORY_DIRECTORY, 'create-kixx');

// npm create launches the bin with Node.js, so it only ever runs there. Under
// the Deno runner, use the node on PATH, which CI sets up for npm install.
const NODE = process.versions.deno ? 'node' : process.execPath;

// Each case spawns a runtime, which can exceed the 1000ms default on a busy
// machine. The child is killed first, so a hang is reported as one.
const TIMEOUT = 10000;
const CHILD_TIMEOUT = 8000;

const BARE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;


describe('the create-kixx manifest', ({ it }) => {

    it('names the package and its one bin', () => {
        assertEqual('create-kixx', manifest.name);
        assertEqual('module', manifest.type);
        assertEqual('./create-kixx.js', manifest.bin?.['create-kixx']);
        assertEqual(1, Object.keys(manifest.bin ?? {}).length, 'bin has one executable');
    });

    it('ships only the bin, the hint, the README, and the license', () => {
        assertEqual('create-kixx.js,install-hint.js,README.md,LICENSE', (manifest.files ?? []).join(','));
    });

    it('runs on Node.js 24 or later, under the MIT license', () => {
        assertEqual('>=24', manifest.engines?.node);
        assertEqual('MIT', manifest.license);
    });

    // npm trusted publishing checks repository.url against the repository.
    it('points at this repository and directory', () => {
        assertEqual('git', manifest.repository?.type);
        assertEqual('https://github.com/kixx-framework/kixx.git', manifest.repository?.url);
        assertEqual('create-kixx', manifest.repository?.directory);
    });

    // TECH-2's one recorded exception (OP2). Its equality with the Kixx
    // version is checked in versions.test.js.
    it('depends on kixx-dev alone, pinned to one exact version', () => {
        assertEqual('kixx-dev', Object.keys(manifest.dependencies ?? {}).join(','));

        const pin = manifest.dependencies['kixx-dev'];

        assert(isNonEmptyString(pin), 'dependencies["kixx-dev"]');
        assertMatches(BARE_VERSION, pin, `dependencies["kixx-dev"] is a bare version, not a range or tag: ${ pin }`);
        assertEqual(undefined, manifest.devDependencies, 'devDependencies');
        assertEqual(undefined, manifest.scripts, 'scripts');
        assertEqual(undefined, manifest.private, 'private');
    });

    it('ships the repository\'s license, byte for byte', async () => {
        const expected = await fsp.readFile(path.join(REPOSITORY_DIRECTORY, 'LICENSE'));
        const actual = await fsp.readFile(path.join(PACKAGE_DIRECTORY, 'LICENSE'));

        assert(expected.equals(actual), 'create-kixx/LICENSE equals LICENSE');
    });
});


// OP5: after a successful text-mode run, create-kixx names the command that
// installs the kixx-dev which just wrote the project.
describe('installHint()', ({ it }) => {
    const version = '7.0.0-alpha.3';

    it('names the exact kixx-dev version after a successful run', () => {
        for (const argv of [ [ 'my-site' ], [ 'my-site', '--yes' ] ]) {
            const hint = installHint({ argv, exitCode: 0, version });

            assert(isNonEmptyString(hint), `a hint for ${ argv.join(' ') }`);
            assertMatches('npm install -g kixx-dev@7.0.0-alpha.3\n', hint);
            assertMatches(/^\n/, hint);
        }
    });

    it('prints nothing with a global flag, alone or among others', () => {
        for (const flag of [ '--json', '--help', '-h', '--version', '-v' ]) {
            assertEqual(null, installHint({ argv: [ flag ], exitCode: 0, version }), flag);
            assertEqual(null, installHint({ argv: [ 'my-site', flag, '--yes' ], exitCode: 0, version }), `my-site ${ flag } --yes`);
        }
    });

    // kixx-dev reads these as positionals or option values, so new runs in
    // text mode and the hint must print.
    it('reads flags as run-cli does: not after --, nor as a string option value', () => {
        for (const flag of [ '--json', '--help', '-h', '--version', '-v' ]) {
            const after = [ 'my-site', '--yes', '--', flag ];
            const value = [ 'my-site', '--repository', flag ];

            assert(isNonEmptyString(installHint({ argv: after, exitCode: 0, version })), after.join(' '));
            assert(isNonEmptyString(installHint({ argv: value, exitCode: 0, version })), value.join(' '));
        }

        assertEqual(null, installHint({ argv: [ 'my-site', '--repository', 'url', '--json' ], exitCode: 0, version }));
        assertEqual(null, installHint({ argv: [ 'my-site', '--json', '--repository' ], exitCode: 0, version }));
    });

    it('knows every string option of new', () => {
        const tokens = [];

        for (const [ name, option ] of Object.entries(NewCommand.options)) {
            if (option.type === 'string') {
                tokens.push(`--${ name }`);

                if (option.short) {
                    tokens.push(`-${ option.short }`);
                }
            }
        }

        assertEqual(JSON.stringify(tokens.sort()), JSON.stringify([ ...NEW_STRING_OPTIONS ].sort()));
    });

    it('prints nothing when new fails', () => {
        for (const exitCode of [ 1, 2, 11 ]) {
            assertEqual(null, installHint({ argv: [ 'my-site' ], exitCode, version }), `exit ${ exitCode }`);
        }
    });
});


// The bin installed as npm lays it out: create-kixx under node_modules/, and
// kixx-dev beside it, here a symbolic link to this devkit. Node.js resolves
// `kixx-dev/cli` through the link and the devkit's package.json exports.
describe('the create-kixx bin', ({ before, after, it }) => {
    let directory;
    let bin;

    before(async () => {
        directory = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'create-kixx-test-')));

        const installed = path.join(directory, 'node_modules', 'create-kixx');

        await fsp.mkdir(installed, { recursive: true });

        for (const fileName of [ 'create-kixx.js', 'install-hint.js', 'package.json' ]) {
            // eslint-disable-next-line no-await-in-loop
            await fsp.copyFile(path.join(PACKAGE_DIRECTORY, fileName), path.join(installed, fileName));
        }

        await fsp.symlink(DEVKIT_DIRECTORY, path.join(directory, 'node_modules', 'kixx-dev'), 'dir');

        bin = path.join(installed, 'create-kixx.js');
    });

    after(async () => {
        if (directory) {
            await fsp.rm(directory, { recursive: true, force: true });
        }
    });

    it('prints kixx-dev\'s version for --version, with no hint', async () => {
        const { code, stdout, stderr } = await runBin(bin, [ '--version' ], directory);

        assertEqual(0, code, stderr);
        assertEqual(`${ denoManifest.version }\n`, stdout);
    }, { timeout: TIMEOUT });

    it('prints new\'s help for --help, with no hint', async () => {
        const { code, stdout, stderr } = await runBin(bin, [ '--help' ], directory);

        assertEqual(0, code, stderr);
        assertMatches('Usage: kixx-dev new', stdout);
        assert(!stdout.includes('npm install -g'), 'printed the hint');
    }, { timeout: TIMEOUT });

    it('writes one envelope naming new for --json --help', async () => {
        const { code, stdout, stderr } = await runBin(bin, [ '--json', '--help' ], directory);

        assertEqual(0, code, stderr);
        assertMatches(/^[^\n]+\n$/, stdout);

        const envelope = JSON.parse(stdout);

        assertEqual(true, envelope.ok);
        assertEqual('new', envelope.command);
    }, { timeout: TIMEOUT });

    it('exits 2 for an unknown flag, with no hint', async () => {
        const { code, stdout, stderr } = await runBin(bin, [ '--nope' ], directory);

        assertEqual(2, code);
        assertEqual('', stdout);
        assertMatches('--nope', stderr);
    }, { timeout: TIMEOUT });
});


function runBin(bin, args, cwd) {
    return new Promise((resolve) => {
        execFile(NODE, [ bin, ...args ], { cwd, timeout: CHILD_TIMEOUT }, (error, stdout, stderr) => {
            resolve({
                code: error ? error.code : 0,
                stdout,
                stderr,
            });
        });
    });
}
