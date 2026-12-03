/**
 * A stand-in for `runProcess()` from `lib/run-process.js`. It records each
 * call and answers with what `respond` returns for it: by default, exit 0
 * with no output.
 *
 * `respond` receives the call (`{ command, args, cwd, env, captureStdout,
 * captureStdoutBytes, shell, stdout, stderr }`) and returns a result, such as
 * `{ exitCode: 1 }`, `{ exitCode: 0, stdoutText: 'abc\n' }`, or
 * `{ notFound: true }`. For a call that captures bytes, return them as
 * `stdoutBytes`, a `Uint8Array`: the fake passes it through as it is. A
 * result may carry `writeStdout` or `writeStderr` text, which the fake writes
 * to the call's streams the way a child's output would be.
 *
 * @param {function(Object): Object} [respond]
 * @returns {Function & { calls: Object[] }} The fake, with the calls it received
 */
export default function createFakeRunProcess(respond = () => ({})) {
    const calls = [];

    async function fakeRunProcess(args) {
        calls.push(args);

        const { writeStdout, writeStderr, ...result } = respond(args) ?? {};

        if (writeStdout) {
            args.stdout?.write(writeStdout);
        }

        if (writeStderr) {
            args.stderr?.write(writeStderr);
        }

        if (result.notFound) {
            return { notFound: true };
        }

        return { exitCode: 0, stdoutText: '', ...result };
    }

    fakeRunProcess.calls = calls;

    return fakeRunProcess;
}
