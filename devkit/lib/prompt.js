/**
 * Reads a value from the operator's terminal, or from an environment
 * variable when one is set. Also asks the operator to pick one of a few
 * choices, or to type an optional value.
 *
 * Every prompt refuses with a UsageError when its input is not a TTY, and
 * when the operator ends the input (Ctrl-D) or cancels (Ctrl-C). A command
 * that prompts must offer a flag for each answer, so a script never needs
 * the terminal.
 * @module prompt
 */

import readline from 'node:readline';
import process from 'node:process';
import { isNonEmptyString, isUndefined } from './vendor/kixx-assert/mod.js';

import UsageError from './usage-error.js';

/**
 * Resolves one value from an environment variable, or by prompting the
 * operator's terminal when the variable is absent.
 *
 * A non-empty environment variable is returned without touching the input
 * stream. Otherwise the input stream must be a TTY; a non-interactive stream
 * fails immediately rather than blocking, naming the variable to set instead.
 * @param {Object} args - Prompt configuration
 * @param {string} args.envVar - Environment variable that bypasses the prompt
 * @param {string} args.label - Operator-facing prompt label, such as "Admin password"
 * @param {boolean} [args.mask=false] - Suppress echo of the typed value
 * @param {NodeJS.ReadableStream} [args.input=process.stdin] - Input stream to read from
 * @param {NodeJS.WritableStream} [args.output=process.stdout] - Output stream for the prompt and echo
 * @param {Object<string, string>} [args.env=process.env] - Environment variables
 * @returns {Promise<string>} The resolved value, trimmed when read from the terminal
 * @throws {UsageError} When the variable is absent and the input stream is not a TTY, or the prompt is cancelled
 */
export async function promptForValue(args) {
    const {
        envVar,
        label,
        mask = false,
        input = process.stdin,
        output = process.stdout,
        env = process.env,
    } = args ?? {};

    const envValue = readEnvironmentValue(env, envVar);
    if (!isUndefined(envValue)) {
        return envValue;
    }

    if (!input.isTTY) {
        throw new UsageError(
            `${ label } is required. Set the ${ envVar } environment variable, or run this command from a terminal.`,
        );
    }

    return await readLineFromTerminal({ label, prompt: `${ label }: `, mask, input, output });
}

/**
 * Resolves one value by prompting twice and requiring both entries to match.
 *
 * Used for a new password, where a typo would otherwise create a credential
 * nobody can use. When the environment variable is set, it is returned
 * directly and the terminal is never touched.
 * @param {Object} args - Prompt configuration
 * @param {string} args.envVar - Environment variable that bypasses both prompts
 * @param {string} args.label - Operator-facing label for the first prompt
 * @param {string} [args.confirmLabel] - Label for the second prompt, defaults to "Confirm <label>"
 * @param {boolean} [args.mask=true] - Suppress echo of the typed value
 * @param {NodeJS.ReadableStream} [args.input=process.stdin] - Input stream to read from
 * @param {NodeJS.WritableStream} [args.output=process.stdout] - Output stream for the prompt and echo
 * @param {Object<string, string>} [args.env=process.env] - Environment variables
 * @returns {Promise<string>} The confirmed value
 * @throws {UsageError} When the two entries differ, or under the same conditions as {@link promptForValue}
 */
export async function promptForValueTwice(args) {
    const {
        envVar,
        label,
        confirmLabel = `Confirm ${ label }`,
        mask = true,
        input = process.stdin,
        output = process.stdout,
        env = process.env,
    } = args ?? {};

    const envValue = readEnvironmentValue(env, envVar);
    if (!isUndefined(envValue)) {
        return envValue;
    }

    const first = await promptForValue({ envVar, label, mask, input, output, env });
    const second = await promptForValue({ envVar, label: confirmLabel, mask, input, output, env });

    if (first !== second) {
        throw new UsageError(`${ label } entries did not match.`);
    }

    return first;
}

/**
 * Reads one secret value from the operator's terminal, masked and asked
 * twice. Unlike {@link promptForValueTwice}, it reads no environment variable
 * and never trims: a secret's spaces are part of it.
 * @param {Object} args - Prompt configuration
 * @param {string} args.label - Operator-facing label, such as "Value of API_KEY for production"; it must hold no secret
 * @param {NodeJS.ReadableStream} [args.input=process.stdin] - Input stream to read from
 * @param {NodeJS.WritableStream} [args.output=process.stdout] - Output stream for the prompts
 * @returns {Promise<string>} The confirmed value, exactly as typed
 * @throws {UsageError} When the input stream is not a TTY, the entries differ, or the prompt is cancelled
 */
export async function promptForSecretTwice(args) {
    const {
        label,
        input = process.stdin,
        output = process.stdout,
    } = args ?? {};

    if (!input.isTTY) {
        throw new UsageError(`${ label } must be entered in a terminal.`);
    }

    const first = await readLineFromTerminal({ label, prompt: `${ label }: `, mask: true, trim: false, input, output });
    const confirmLabel = `Confirm ${ label.charAt(0).toLowerCase() }${ label.slice(1) }`;
    const second = await readLineFromTerminal({ label, prompt: `${ confirmLabel }: `, mask: true, trim: false, input, output });

    if (first !== second) {
        throw new UsageError(`${ label }: the two entries did not match.`);
    }

    return first;
}

/**
 * Asks the operator to pick one of the choices, listed by number.
 *
 * The answer is a choice's number or its exact value. An empty line takes
 * the default. Any other answer is refused, naming the valid choices: the
 * operator runs the command again. It never asks twice.
 * @param {Object} args - Prompt configuration
 * @param {string} args.label - Operator-facing question, such as "Targets"
 * @param {Array<{value: string, description: string}>} args.choices - In the order to list them
 * @param {string} args.defaultValue - The value of one of the choices
 * @param {NodeJS.ReadableStream} [args.input=process.stdin] - Input stream to read from
 * @param {NodeJS.WritableStream} [args.output=process.stdout] - Output stream for the list and the prompt
 * @returns {Promise<string>} The chosen value
 * @throws {UsageError} When the input stream is not a TTY, the prompt is cancelled, or the answer is not a choice
 */
export async function promptForChoice(args) {
    const {
        label,
        choices,
        defaultValue,
        input = process.stdin,
        output = process.stdout,
    } = args ?? {};

    if (!input.isTTY) {
        throw new UsageError(`${ label } must be chosen in a terminal. Pass it as a flag instead.`);
    }

    const list = choices.map(({ value, description }, index) => `  ${ index + 1 }. ${ value } - ${ description }\n`);

    output.write(`${ label }:\n${ list.join('') }`);

    const answer = await readLineFromTerminal({ label, prompt: `${ label } [${ defaultValue }]: `, input, output });

    if (answer === '') {
        return defaultValue;
    }

    const byNumber = /^[0-9]+$/.test(answer) ? choices[Number(answer) - 1] : undefined;
    const chosen = byNumber ?? choices.find(({ value }) => value === answer);

    if (!chosen) {
        const valid = choices.map(({ value }, index) => `${ index + 1 } (${ value })`).join(', ');
        throw new UsageError(`"${ answer }" is not a choice for ${ label }. Choose one of ${ valid }.`);
    }

    return chosen.value;
}

/**
 * Asks the operator for a value they may leave blank.
 * @param {Object} args - Prompt configuration
 * @param {string} args.label - Operator-facing prompt label, such as "GitHub repository URL (optional)"
 * @param {NodeJS.ReadableStream} [args.input=process.stdin] - Input stream to read from
 * @param {NodeJS.WritableStream} [args.output=process.stdout] - Output stream for the prompt and echo
 * @returns {Promise<string|null>} The trimmed line, or null for an empty one
 * @throws {UsageError} When the input stream is not a TTY, or the prompt is cancelled
 */
export async function promptForOptionalValue(args) {
    const {
        label,
        input = process.stdin,
        output = process.stdout,
    } = args ?? {};

    if (!input.isTTY) {
        throw new UsageError(`${ label } must be entered in a terminal. Pass it as a flag instead.`);
    }

    const answer = await readLineFromTerminal({ label, prompt: `${ label }: `, input, output });

    return answer === '' ? null : answer;
}

function readEnvironmentValue(env, envVar) {
    const value = env?.[envVar];

    if (isNonEmptyString(value) && value.trim().length > 0) {
        return value;
    }

    return undefined;
}

// Writes the prompt, reads one line, and resolves it, trimmed unless `trim`
// is false. `label` names the value in the error for a cancelled prompt.
function readLineFromTerminal(args) {
    const { label, prompt, mask = false, trim = true, input, output } = args;

    return new Promise((resolve, reject) => {
        const rl = readline.createInterface({ input, output, terminal: true });

        if (mask) {
            // readline has no public option for a silent prompt. Overriding
            // this internal hook is the standard workaround for suppressing
            // per-keystroke echo without hand-rolling raw mode handling.
            rl._writeToOutput = () => {};
        }

        output.write(prompt);

        rl.on('line', (line) => {
            if (mask) {
                output.write('\n');
            }
            // Resolve before closing: closing emits 'close', and the promise
            // must already be settled so that handler's rejection is a no-op.
            resolve(trim ? line.trim() : line);
            rl.close();
        });

        // Fires on EOF (Ctrl-D) and Ctrl-C, and after our own rl.close()
        // above, where the promise is already settled.
        rl.on('close', () => {
            reject(new UsageError(`${ label } was not provided.`));
        });
    });
}
