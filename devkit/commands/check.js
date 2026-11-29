import process from 'node:process';
import { ContentCheckFailedError, checkContent, formatCheckReport } from '../lib/content/check-content.js';


export default class CheckCommand {

    static description = `
        Check the project's content as it is on disk: compile every page,
        template, and static asset with the project's own compiler, and list
        every problem and every page. It exits 10 when there is a problem.
    `;

    static requiresTooling = true;

    #projectDirectory;
    #tooling;
    #output;

    constructor(args) {
        const {
            projectDirectory,
            tooling,
            output = process.stdout,
        } = args ?? {};

        this.#projectDirectory = projectDirectory;
        this.#tooling = tooling;
        this.#output = output;
    }

    async run() {
        const report = await checkContent({
            projectDirectory: this.#projectDirectory,
            tooling: this.#tooling,
        });

        // Fixed lines, made to be searched: file paths and page URLs are
        // never wrapped.
        this.#output.write(`${ formatCheckReport(report).join('\n') }\n`);

        // The failure still returns the report: the runner puts the error's
        // data in the envelope.
        if (report.problemCount > 0) {
            throw new ContentCheckFailedError(report);
        }

        return report;
    }
}
