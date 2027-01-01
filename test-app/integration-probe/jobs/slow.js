// Long enough that a test sees it running and then sends a signal, and short
// enough to end inside the server's 8-second drain and a test's 10 seconds.
const DURATION_MS = 4000;

export const description = 'Test only. Takes four seconds.';

export async function handler() {
    await new Promise((resolve) => {
        setTimeout(resolve, DURATION_MS);
    });
}
