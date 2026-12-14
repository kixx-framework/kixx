import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { startLongRun } from '../../../../test-app/test/test-helpers/long-run.js';
import { createFakeClock, createFakeSpawn } from '../../lib/process-fakes.js';


// A sentinel: it may reach the child's environment and nothing else.
const SECRET = `secret-${ crypto.randomUUID() }`;

function start(overrides = {}) {
    const clock = createFakeClock();
    const spawn = createFakeSpawn((call) => {
        call.child.onKill = (signal) => call.child.exit(null, signal);
    });

    const run = startLongRun({
        spawn,
        kill: spawn.kill,
        clock,
        command: '/made-up/node',
        args: [ 'tool.js', 'deploy' ],
        cwd: '/made-up/project',
        env: { PATH: '/bin', TOKEN: SECRET },
        ...overrides,
    });

    return { run, clock, spawn, call: spawn.calls[0], child: spawn.calls[0].child };
}


describe('test-app/test/test-helpers/long-run.js', ({ it }) => {
    it('starts the command with its arguments, directory, and environment, and returns at once', () => {
        const { run, call } = start();

        assertEqual('/made-up/node', call.command);
        assertEqual('["tool.js","deploy"]', JSON.stringify(call.args));
        assertEqual('/made-up/project', call.options.cwd);
        assertEqual(SECRET, call.options.env.TOKEN);
        assertEqual('["ignore","pipe","pipe"]', JSON.stringify(call.options.stdio));
        assertEqual(null, run.outcome());
    });

    it('settled() resolves false while the command runs, and true once it has ended', async () => {
        const { run, child, clock } = start();
        const before = clock.now();

        assertEqual(false, await run.settled(8000));
        assertEqual(before + 8000, clock.now());

        child.write('stdout', '{"ok":');
        child.write('stderr', 'progress\n');
        child.write('stdout', 'true}');
        child.exit(0);

        assertEqual(true, await run.settled(8000));
        assertEqual(true, await run.settled(0));

        const outcome = run.outcome();

        assertEqual(0, outcome.exitCode);
        assertEqual('{"ok":true}', outcome.stdout);
        assertEqual('progress\n', outcome.stderr);
        assertEqual(false, outcome.timedOut);
        assertEqual(false, outcome.stopped);
        assertEqual(8000, outcome.milliseconds);
    });

    it('settled() resolves as soon as the command ends, before its wait is over', async () => {
        const { run, child, clock } = start();
        const before = clock.now();

        clock.setTimeout(() => child.exit(3), 500);

        assertEqual(true, await run.settled(8000));
        assertEqual(before + 500, clock.now());
        assertEqual(3, run.outcome().exitCode);
    });

    it('kills a command that runs past its limit, with process.kill and never the child\'s own kill', async () => {
        const { run, child } = start({ timeoutMs: 1000 });

        assertEqual(true, await run.settled(5000));

        const outcome = run.outcome();

        assertEqual(null, outcome.exitCode);
        assertEqual('SIGKILL', outcome.signal);
        assertEqual(true, outcome.timedOut);
        assertEqual('["SIGKILL"]', JSON.stringify(child.signals));
        assertEqual(0, child.ownKills.length);
    });

    it('stop() kills a running command, and does nothing to one that has ended', async () => {
        const first = start();
        const stopped = await first.run.stop();

        assertEqual(true, stopped.stopped);
        assertEqual(false, stopped.timedOut);
        assertEqual('["SIGKILL"]', JSON.stringify(first.child.signals));

        const second = start();

        second.child.exit(0);

        assertEqual(0, (await second.run.stop()).exitCode);
        assertEqual(0, second.child.signals.length);
    });

    it('a command that can\'t be started ends with a start failure: a code, never a message', async () => {
        const { run, child } = start();

        child.emit('error', Object.assign(new Error(`spawn failed near ${ SECRET }`), { code: 'ENOENT' }));

        assertEqual(true, await run.settled(0));
        assertEqual('ENOENT', run.outcome().startFailure);
        assertEqual(null, run.outcome().exitCode);
        assertEqual(false, JSON.stringify(run.outcome()).includes(SECRET));
    });
});
