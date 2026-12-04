import { describe } from 'kixx-test';
import { assert, assertEqual } from '../../../lib/vendor/kixx-assert/mod.js';
import { createNoPromptEnv } from '../../../lib/git/no-prompt-env.js';
import createFakeRunProcess from '../../helpers/fake-run-process.js';


const DIRECTORY = '/projects/my-site';


describe('createNoPromptEnv()', ({ it }) => {

    it('turns off git\'s prompts and ssh\'s, keeping the rest of the environment', async () => {
        const runProcess = createFakeRunProcess(() => ({ exitCode: 1 }));
        const env = { PATH: '/bin' };

        const result = await createNoPromptEnv({ directory: DIRECTORY, env, runProcess });

        assertEqual('/bin', result.PATH);
        assertEqual('0', result.GIT_TERMINAL_PROMPT);
        assertEqual('ssh -o BatchMode=yes', result.GIT_SSH_COMMAND);
        assertEqual('PATH', Object.keys(env).join(','), 'the given environment is not changed');
    });

    it('reads the configured ssh command in the repository, capturing it', async () => {
        const runProcess = createFakeRunProcess(() => ({ exitCode: 1 }));

        await createNoPromptEnv({ directory: DIRECTORY, env: {}, runProcess });

        const [ call ] = runProcess.calls;

        assertEqual(1, runProcess.calls.length);
        assertEqual('git config --get core.sshCommand', `${ call.command } ${ call.args.join(' ') }`);
        assertEqual(DIRECTORY, call.cwd);
        assertEqual(true, call.captureStdout);
    });

    it('adds BatchMode to a configured core.sshCommand', async () => {
        const runProcess = createFakeRunProcess(() => ({ stdoutText: 'ssh -i ~/.ssh/deploy\n' }));

        const result = await createNoPromptEnv({ directory: DIRECTORY, env: {}, runProcess });

        assertEqual('ssh -i ~/.ssh/deploy -o BatchMode=yes', result.GIT_SSH_COMMAND);
    });

    it('falls back to ssh when git is not found', async () => {
        const runProcess = createFakeRunProcess(() => ({ notFound: true }));

        const result = await createNoPromptEnv({ directory: DIRECTORY, env: {}, runProcess });

        assertEqual('ssh -o BatchMode=yes', result.GIT_SSH_COMMAND);
    });

    it('leaves a GIT_SSH_COMMAND or a GIT_SSH the user set alone, and runs nothing', async () => {
        for (const name of [ 'GIT_SSH_COMMAND', 'GIT_SSH' ]) {
            const runProcess = createFakeRunProcess();

            // eslint-disable-next-line no-await-in-loop
            const result = await createNoPromptEnv({ directory: DIRECTORY, env: { [name]: 'my-ssh' }, runProcess });

            assertEqual(0, runProcess.calls.length);
            assertEqual('my-ssh', result[name]);
            assertEqual('0', result.GIT_TERMINAL_PROMPT);
            assert(name === 'GIT_SSH_COMMAND' || !Object.hasOwn(result, 'GIT_SSH_COMMAND'), 'adds no ssh command');
        }
    });
});
