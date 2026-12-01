import fsp from 'node:fs/promises';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';


// No agent can run the release workflow, so this pins, as text, the
// invariants a typo would break. There is no YAML parser here (TECH-6).
const RELEASE_URL = new URL('../../.github/workflows/release.yml', import.meta.url);
const CI_URL = new URL('../../.github/workflows/ci.yml', import.meta.url);

// The text of one top-level job: from its key to the next job's key.
function jobText(workflow, name) {
    const start = workflow.indexOf(`\n  ${ name }:\n`);

    assert(start !== -1, `release.yml has a job "${ name }"`);

    const rest = workflow.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[a-z][a-z-]*:\n/);

    return next === -1 ? rest : rest.slice(0, next + 1);
}

function count(text, substring) {
    return text.split(substring).length - 1;
}


describe('release.yml (OP3)', ({ before, it }) => {
    let workflow;
    let ciWorkflow;

    before(async () => {
        workflow = await fsp.readFile(RELEASE_URL, 'utf8');
        ciWorkflow = await fsp.readFile(CI_URL, 'utf8');
    });

    it('triggers only on the two version tag patterns', () => {
        const trigger = workflow.slice(workflow.indexOf('\non:\n'), workflow.indexOf('\npermissions:\n'));

        assertEqual([
            '',
            'on:',
            '  push:',
            '    tags:',
            '      - \'v[0-9]+.[0-9]+.[0-9]+\'',
            '      - \'v[0-9]+.[0-9]+.[0-9]+-*\'',
            '',
        ].join('\n'), trigger);
        assert(!workflow.includes('branches'), 'no branch trigger');
        assert(!workflow.includes('workflow_dispatch'), 'no manual trigger');
    });

    it('reads only contents at the top level, and grants id-token only to publish', () => {
        const header = workflow.slice(0, workflow.indexOf('\njobs:\n'));

        assert(header.includes('\npermissions:\n  contents: read\n'), 'top-level contents: read');
        assertEqual(1, count(workflow, 'id-token: write'));
        assert(jobText(workflow, 'publish').includes('id-token: write'), 'publish has id-token: write');
    });

    it('publishes only from the release environment, after the tag check and the full CI', () => {
        const publish = jobText(workflow, 'publish');

        assertEqual(1, count(workflow, 'environment:'));
        assert(publish.includes('\n    environment: release\n'), 'environment: release');
        assert(publish.includes('\n    needs: [ check-tag, ci ]\n'), 'publish needs check-tag and ci');
        assert(jobText(workflow, 'ci').includes('\n    needs: check-tag\n'), 'ci needs check-tag');
        assert(jobText(workflow, 'ci').includes('\n    uses: ./.github/workflows/ci.yml\n'), 'ci calls ci.yml');
        assert(ciWorkflow.includes('\n  workflow_call:\n'), 'ci.yml is callable');
    });

    it('checks the tag against the manifests and main', () => {
        const checkTag = jobText(workflow, 'check-tag');

        assert(checkTag.includes('node tools/check-release.js "$GITHUB_REF_NAME" >> "$GITHUB_OUTPUT"'), 'check-release');
        assert(checkTag.includes('git merge-base --is-ancestor "$GITHUB_SHA" origin/main'), 'on main');
        assert(checkTag.includes('fetch-depth: 0'), 'full history');
    });

    it('publishes to JSR, then kixx-dev, then create-kixx, on the derived dist-tag', () => {
        const publish = jobText(workflow, 'publish');
        const jsr = publish.indexOf('deno publish --config devkit/deno.json\n');
        const kixxDev = publish.indexOf('npm publish ./devkit --tag "$DIST_TAG" --access public\n');
        const createKixx = publish.indexOf('npm publish ./create-kixx --tag "$DIST_TAG" --access public\n');

        assert(jsr !== -1, 'JSR publish');
        assert(kixxDev > jsr, 'kixx-dev after JSR');
        assert(createKixx > kixxDev, 'create-kixx after kixx-dev');
        assertEqual(2, count(workflow, 'npm publish '));
    });

    it('skips a version a registry already has', () => {
        const publish = jobText(workflow, 'publish');

        assert(publish.includes('https://jsr.io/@kixx/dev/meta.json'), 'JSR check');
        assert(publish.includes('npm view "kixx-dev@$VERSION" version'), 'kixx-dev check');
        assert(publish.includes('npm view "create-kixx@$VERSION" version'), 'create-kixx check');
    });

    it('never publishes dirty, forced, with a token, or moves a dist-tag', () => {
        const realPublishes = workflow.split('\n').filter((line) => line.includes('deno publish') && !line.includes('--dry-run'));

        assertEqual(1, realPublishes.length);
        assert(!realPublishes[0].includes('--allow-dirty'), 'no --allow-dirty on the real deno publish');
        assert(!/npm publish[^\n]*--force/.test(workflow), 'no --force');
        assert(!workflow.includes('NODE_AUTH_TOKEN'), 'no NODE_AUTH_TOKEN');
        assert(!workflow.includes('secrets.'), 'no secrets');
        assert(!workflow.includes('npm dist-tag'), 'no dist-tag moves');
    });

    it('uses a concurrency group of its own', () => {
        const match = /\nconcurrency:\n {2}group: (.+)\n/.exec(workflow);

        assert(match, 'a top-level concurrency group');
        // Built by concatenation: these are GitHub expressions, not templates.
        assert(!match[1].startsWith('$' + '{{ github.workflow }}'), 'not the group ci.yml computes');
        assertEqual('publish-$' + '{{ github.ref }}', match[1]);
    });
});
