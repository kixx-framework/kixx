import process from 'node:process';
import { requireOrigin, resolveDeployKey, resolveEnvironment } from '../../lib/environments/resolve-environment.js';
import AdminAPIClient from '../../lib/admin/admin-api-client.js';
import { renderUploadedFile, uploadMedia as defaultUploadMedia } from '../../lib/media/upload-media.js';


export default class MediaUploadCommand {

    static description = `
        Upload images to an environment's site as its media, and print the
        /media/ path of each one. The site answers with the same path when it
        already has a file, so running the command again is safe.
    `;

    // Reads the environment's origin and deploy key from the project's settings.
    static requiresProject = true;

    static options = {
        environment: {
            type: 'string',
            short: 'e',
            description: 'The environment to use, such as production',
        },
        file: {
            type: 'string',
            multiple: true,
            short: 'f',
            description: 'One file to upload. Give the option once for each file, and at least once',
        },
    };

    #config;
    #secrets;
    #cwd;
    #output;
    #env;
    #createClient;
    #uploadMedia;

    constructor(args) {
        const {
            config,
            secrets,
            cwd = process.cwd(),
            output = process.stdout,
            env = process.env,
            createClient = (options) => new AdminAPIClient(options),
            uploadMedia = defaultUploadMedia,
        } = args ?? {};

        this.#config = config;
        this.#secrets = secrets;
        this.#cwd = cwd;
        this.#output = output;
        this.#env = env;
        this.#createClient = createClient;
        this.#uploadMedia = uploadMedia;
    }

    async run(options) {
        const environment = resolveEnvironment({ environment: options?.environment, config: this.#config });
        const origin = requireOrigin(environment);

        const { deployKey, source } = resolveDeployKey({
            environment: environment.name,
            secrets: this.#secrets,
            env: this.#env,
        });

        return await this.#uploadMedia({
            client: this.#createClient({ origin, deployKey }),
            target: { environment: environment.name, origin, deployKeySource: source },
            files: options?.file,
            cwd: this.#cwd,
            // Written as each file lands, so the paths are shown even when a
            // later file fails.
            onUploaded: (uploaded) => {
                this.#output.write(renderUploadedFile(uploaded));
            },
        });
    }
}
