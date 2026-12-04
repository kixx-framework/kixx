import { PassThrough } from 'node:stream';

import { describe } from 'kixx-test';
import { assert, assertEqual } from '../../lib/vendor/kixx-assert/mod.js';

import * as prompt from '../../lib/prompt.js';

const { promptForChoice, promptForOptionalValue, promptForSecretTwice, promptForValue, promptForValueTwice } = prompt;

const ENV_VAR = 'KIXX_TEST_PROMPT_VALUE';


describe('prompt', ({ it }) => {

    it('exports no confirmation prompt', () => {
        assertEqual(
            'promptForChoice,promptForOptionalValue,promptForSecretTwice,promptForValue,promptForValueTwice',
            Object.keys(prompt).sort().join(','),
        );
    });

    it('returns a set environment variable without reading the input stream', async () => {
        const input = makeTerminal({ isTTY: true });

        const value = await promptForValue({
            envVar: ENV_VAR,
            label: 'Value',
            input,
            output: input.output,
            env: { [ENV_VAR]: 'from-env' },
        });

        assertEqual('from-env', value);
        assertEqual('', input.written());
    });

    it('treats an empty or whitespace-only environment variable as absent', async () => {
        const input = makeTerminal({ isTTY: true });

        const promise = promptForValue({
            envVar: ENV_VAR,
            label: 'Value',
            input,
            output: input.output,
            env: { [ENV_VAR]: '   ' },
        });

        input.write('typed-value\n');

        assertEqual('typed-value', await promise);
    });

    it('reads a visible line from the input stream and returns it trimmed', async () => {
        const input = makeTerminal({ isTTY: true });

        const promise = promptForValue({
            envVar: ENV_VAR,
            label: 'Value',
            input,
            output: input.output,
            env: {},
        });

        input.write('  hello world  \n');

        assertEqual('hello world', await promise);
    });

    it('reads a masked line without echoing the typed characters', async () => {
        const input = makeTerminal({ isTTY: true });

        const promise = promptForValue({
            envVar: ENV_VAR,
            label: 'Secret',
            mask: true,
            input,
            output: input.output,
            env: {},
        });

        input.write('super-secret\n');

        assertEqual('super-secret', await promise);
        assert(!input.written().includes('super-secret'), 'the output stream contains the typed secret');
    });

    it('throws a UsageError naming the environment variable when stdin is not a TTY', async () => {
        const input = makeTerminal({ isTTY: false });

        const caught = await catchAsyncError(() => promptForValue({
            envVar: ENV_VAR,
            label: 'Value',
            input,
            output: input.output,
            env: {},
        }));

        assert(caught, 'expected an error to be thrown');
        assertEqual('UsageError', caught.name);
        assert(caught.message.includes(ENV_VAR), 'expected the message to name the env var');
    });

    it('produces a UsageError instead of hanging on EOF', async () => {
        const input = makeTerminal({ isTTY: true });

        const promise = promptForValue({
            envVar: ENV_VAR,
            label: 'Value',
            input,
            output: input.output,
            env: {},
        });

        input.end();
        const caught = await catchAsyncError(() => promise);

        assert(caught, 'expected an error to be thrown');
        assertEqual('UsageError', caught.name);
    });

    it('prompts twice and succeeds when both entries match', async () => {
        const input = makeTerminal({ isTTY: true });

        const promise = promptForValueTwice({
            envVar: ENV_VAR,
            label: 'Password',
            input,
            output: input.output,
            env: {},
        });

        input.write('matching-value\n');
        input.write('matching-value\n');

        assertEqual('matching-value', await promise);
    });

    it('returns the environment variable once without prompting twice', async () => {
        const input = makeTerminal({ isTTY: false });

        const value = await promptForValueTwice({
            envVar: ENV_VAR,
            label: 'Password',
            input,
            output: input.output,
            env: { [ENV_VAR]: 'from-env' },
        });

        assertEqual('from-env', value);
        assertEqual('', input.written());
    });

    it('throws a UsageError without revealing either value when entries differ', async () => {
        const input = makeTerminal({ isTTY: true });

        const promise = promptForValueTwice({
            envVar: ENV_VAR,
            label: 'Password',
            input,
            output: input.output,
            env: {},
        });

        input.write('first-value\n');
        input.write('second-value\n');
        const caught = await catchAsyncError(() => promise);

        assert(caught, 'expected an error to be thrown');
        assertEqual('UsageError', caught.name);
        assert(!caught.message.includes('first-value'));
        assert(!caught.message.includes('second-value'));
    });
});

// SCAF-2: `kixx-dev new` asks for its targets with a choice, and for an
// optional repository URL.
describe('promptForChoice', ({ it }) => {
    const CHOICES = Object.freeze([
        { value: 'both', description: 'Cloudflare and Node.js' },
        { value: 'cloudflare', description: 'Cloudflare' },
        { value: 'node', description: 'Node.js' },
    ]);

    function ask(input) {
        return promptForChoice({
            label: 'Targets',
            choices: CHOICES,
            defaultValue: 'both',
            input,
            output: input.output,
        });
    }

    it('lists the choices by number and names the default in the prompt', async () => {
        const input = makeTerminal({ isTTY: true });
        const promise = ask(input);

        input.write('\n');
        await promise;

        const expected = 'Targets:\n  1. both - Cloudflare and Node.js\n  2. cloudflare - Cloudflare\n  3. node - Node.js\nTargets [both]: ';

        // The terminal echoes what was typed after the prompt.
        assert(input.written().startsWith(expected), input.written());
    });

    it('takes a choice by its number', async () => {
        const input = makeTerminal({ isTTY: true });
        const promise = ask(input);

        input.write('3\n');

        assertEqual('node', await promise);
    });

    it('takes a choice by its exact value, trimmed', async () => {
        const input = makeTerminal({ isTTY: true });
        const promise = ask(input);

        input.write('  cloudflare \n');

        assertEqual('cloudflare', await promise);
    });

    it('takes the default for an empty line', async () => {
        const input = makeTerminal({ isTTY: true });
        const promise = ask(input);

        input.write('\n');

        assertEqual('both', await promise);
    });

    it('refuses an answer that is not a choice, naming the valid ones', async () => {
        for (const answer of [ '4', '0', 'Node', 'deno' ]) {
            const input = makeTerminal({ isTTY: true });
            const promise = ask(input);

            input.write(`${ answer }\n`);

            const caught = await catchAsyncError(() => promise);

            assert(caught, `expected "${ answer }" to be refused`);
            assertEqual('UsageError', caught.name);
            assert(caught.message.includes(`"${ answer }"`), caught.message);
            assert(caught.message.includes('1 (both), 2 (cloudflare), 3 (node)'), caught.message);
        }
    });

    it('refuses when stdin is not a TTY, without writing anything', async () => {
        const input = makeTerminal({ isTTY: false });
        const caught = await catchAsyncError(() => ask(input));

        assert(caught, 'expected an error to be thrown');
        assertEqual('UsageError', caught.name);
        assert(caught.message.includes('flag'), caught.message);
        assertEqual('', input.written());
    });

    it('refuses on EOF instead of hanging', async () => {
        const input = makeTerminal({ isTTY: true });
        const promise = ask(input);

        input.end();

        const caught = await catchAsyncError(() => promise);

        assert(caught, 'expected an error to be thrown');
        assertEqual('UsageError', caught.name);
    });
});

describe('promptForOptionalValue', ({ it }) => {
    function ask(input) {
        return promptForOptionalValue({ label: 'Repository URL (optional)', input, output: input.output });
    }

    it('resolves the trimmed value given', async () => {
        const input = makeTerminal({ isTTY: true });
        const promise = ask(input);

        input.write('  https://github.com/example/site.git  \n');

        assertEqual('https://github.com/example/site.git', await promise);
        assert(input.written().startsWith('Repository URL (optional): '), input.written());
    });

    it('resolves null for a blank line', async () => {
        const input = makeTerminal({ isTTY: true });
        const promise = ask(input);

        input.write('   \n');

        assertEqual(null, await promise);
    });

    it('refuses when stdin is not a TTY', async () => {
        const input = makeTerminal({ isTTY: false });
        const caught = await catchAsyncError(() => ask(input));

        assert(caught, 'expected an error to be thrown');
        assertEqual('UsageError', caught.name);
        assertEqual('', input.written());
    });

    it('refuses on EOF instead of hanging', async () => {
        const input = makeTerminal({ isTTY: true });
        const promise = ask(input);

        input.end();

        const caught = await catchAsyncError(() => promise);

        assert(caught, 'expected an error to be thrown');
        assertEqual('UsageError', caught.name);
    });
});

describe('promptForSecretTwice()', ({ it }) => {
    const ask = (input) => promptForSecretTwice({ label: 'Value of API_KEY for production', input, output: input.output });

    it('asks twice, masked, and returns the value untrimmed', async () => {
        const input = makeTerminal({ isTTY: true });
        const promise = ask(input);

        await typeLines(input, [ '  s3cret value ', '  s3cret value ' ]);

        assertEqual('  s3cret value ', await promise);
        assert(input.written().includes('Value of API_KEY for production: '), input.written());
        assert(input.written().includes('Confirm value of API_KEY for production: '), input.written());
        assert(!input.written().includes('s3cret'), 'the output holds the secret');
    });

    it('reads no environment variable', async () => {
        const input = makeTerminal({ isTTY: false });
        const caught = await catchAsyncError(() => promptForSecretTwice({
            label: 'Value',
            input,
            output: input.output,
            env: { [ENV_VAR]: 'from-env' },
        }));

        assertEqual('UsageError', caught?.name);
        assertEqual('', input.written());
    });

    it('refuses entries that differ, quoting neither', async () => {
        const input = makeTerminal({ isTTY: true });
        const promise = ask(input);

        await typeLines(input, [ 'first-secret', 'second-secret' ]);

        const caught = await catchAsyncError(() => promise);

        assertEqual('UsageError', caught?.name);
        assert(caught.message.includes('did not match'), caught.message);
        assert(!caught.message.includes('secret-'), caught.message);
    });

    it('refuses on EOF instead of hanging', async () => {
        const input = makeTerminal({ isTTY: true });
        const promise = ask(input);

        input.end();

        assertEqual('UsageError', (await catchAsyncError(() => promise))?.name);
    });
});

// Writes each line only after the prompt before it has been written, as a
// person at a terminal would.
async function typeLines(input, lines) {
    for (const line of lines) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => {
            setTimeout(resolve, 5);
        });
        input.write(`${ line }\n`);
    }
}

function makeTerminal(options) {
    const { isTTY } = options ?? {};
    const input = new PassThrough();
    const output = new PassThrough();

    input.isTTY = isTTY;

    let buffer = '';
    output.on('data', (chunk) => {
        buffer += chunk.toString();
    });

    input.output = output;
    input.written = () => buffer;

    return input;
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}
