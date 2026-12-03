import process from 'node:process';
import { wrapText } from '../../lib/text-wrap.js';
import { assert, isNonEmptyString } from '../../lib/vendor/kixx-assert/mod.js';


// The server stores a key as its SHA-256, in lowercase hex.
const HASH_PATTERN = /^[0-9a-f]{64}$/;


export default class DeployKeyGenerateCommand {

    static description = `
        Make a new deploy key and its hash. The key is shown once and saved
        nowhere: put it where kixx-dev reads it, and the hash on the server
    `;

    // The project's own Kixx makes the key, so it is one its server accepts.
    static requiresTooling = true;

    #tooling;
    #output;
    #json;

    constructor(args) {
        const {
            tooling,
            output = process.stdout,
            json = false,
        } = args ?? {};

        this.#tooling = tooling;
        this.#output = output;
        this.#json = json;
    }

    async run() {
        const { generateDeployKey } = await this.#tooling.loadDeployKey();
        const { key, hash } = (await generateDeployKey()) ?? {};

        // The message must never hold what was made: it may be a key.
        assert(
            isNonEmptyString(key) && isNonEmptyString(hash) && HASH_PATTERN.test(hash),
            'The project\'s generateDeployKey() did not resolve a key and a 64-character lowercase hex hash',
        );

        // Under --json the envelope is the one place the key is shown.
        if (!this.#json) {
            this.#output.write(formatResult({ key, hash }));
        }

        // The one command that returns a secret: showing a new key is its job.
        return { key, hash };
    }
}


function formatResult({ key, hash }) {
    const blocks = [
        'The deploy key. It is shown this once and is not saved anywhere:',
        `    ${ key }`,
        'Its hash, which is the server\'s DEPLOY_KEY_HASH:',
        `    ${ hash }`,
        'Where each goes:',
        [
            '- The key: where kixx-dev reads it. Either the KIXX_DEPLOY_KEY environment variable, such as a CI '
            + 'secret, or app.environments.<env>.deployKey in .kixx/secrets.json, which git must ignore.',
            '- The hash: the server\'s secrets, as DEPLOY_KEY_HASH. On a Node.js or Deno host that is the '
            + '.env.<env>.secrets file.',
        ].map((line) => wrapText(line)).join('\n'),
    ];

    return `${ blocks.join('\n\n') }\n`;
}
