import process from 'node:process';
import { formatRoutes } from '../lib/inspect/format-routes.js';


export default class RoutesCommand {

    static description = `
        List the project's routes in the order the router matches them, with
        each target's methods, name, and handlers. It reads virtual-hosts.js
        without starting the app, so it needs no config and no secrets. Page
        URLs are not routes: "kixx-dev check" lists them.
    `;

    static requiresTooling = true;

    #tooling;
    #output;

    constructor(args) {
        const {
            tooling,
            output = process.stdout,
        } = args ?? {};

        this.#tooling = tooling;
        this.#output = output;
    }

    async run() {
        const { tooling, loadVirtualHosts } = this.#tooling;

        // Importing virtual-hosts.js imports the routes modules it names.
        // Nothing is booted: the route table is data once it is imported.
        const specifications = await loadVirtualHosts();

        // The description is the project's own, so its shape is core's and
        // this command adds and removes no field.
        const virtualHosts = tooling.describeVirtualHosts(specifications);

        this.#output.write(`${ formatRoutes(virtualHosts).join('\n') }\n`);

        return { virtualHosts };
    }
}
