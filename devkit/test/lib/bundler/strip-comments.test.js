import { describe } from 'kixx-test';
import { assert, assertEqual } from '../../../lib/vendor/kixx-assert/mod.js';
import { parseJavaScript } from '../../../lib/parse-javascript.js';
import stripComments from '../../../lib/bundler/strip-comments.js';

describe('stripComments', ({ it }) => {
    it('removes line, block, and JSDoc comments while preserving lines', () => {
        const source = [
            '// line comment',
            '/** JSDoc comment */',
            'export const first = 1; /* inline block */',
            '/* block comment',
            '   over two lines */',
            'export const second = 2;',
        ].join('\n');
        const result = stripComments(source);

        assertEqual(source.split('\n').length, result.source.split('\n').length);
        assertEqual(6, getLine(result.source, 'export const second = 2;'));
        assertEqual(false, result.source.includes('comment'));
        assertEqual('Program', result.ast.type);
    });

    it('puts one space where a comment with no line break was', () => {
        // `a/**/b` alone is not a module, so the two tokens are ones that
        // may follow each other.
        assertEqual('typeof b', stripComments('typeof/**/b').source);
        assertEqual('export default 1;', stripComments('export/* x */default/**/1;').source.replaceAll(/ +/g, ' '));
        assertEqual('a in b', stripComments('a/**/in/* x */b').source);
    });

    it('keeps the line break that ends a line comment', () => {
        assertEqual('a  \nb', stripComments('a // x\nb').source);
    });

    it('keeps exactly the line breaks of a multi-line block comment', () => {
        const source = 'a /* one\n two\n three */ b\nc';
        const result = stripComments(source);

        assertEqual('a \n\n b\nc', result.source);
        assertEqual(source.split('\n').length, result.source.split('\n').length);
    });

    it('keeps two imports apart when only a comment separates their tokens', () => {
        const source = [
            'import{a}from/* first */"./a.js";',
            'import b/**/from"./b.js";',
            'export/* why */default/**/a+b;',
        ].join('\n');
        const result = stripComments(source);
        const ast = parseJavaScript(result.source, { ecmaVersion: 'latest', sourceType: 'module' });

        assertEqual(importsOf(result.ast).join(','), importsOf(ast).join(','));
        assertEqual('./a.js,./b.js', importsOf(ast).join(','));
        assertEqual(result.ast.body.map((node) => node.type).join(','), ast.body.map((node) => node.type).join(','));
        assertEqual(3, result.source.split('\n').length);
    });

    it('leaves comment-like text in literals untouched', () => {
        const source = [
            'const string = "// not a comment";',
            'const template = `/* not a comment */`;',
            'const regularExpression = /\\/\\* not a comment \\*\\//;',
        ].join('\n');
        const result = stripComments(source);

        assertEqual(source, result.source);
    });

    it('preserves a leading hashbang', () => {
        const source = '#!/usr/bin/env node\n// comment\nexport default 1;';
        const result = stripComments(source);

        assertEqual('#!/usr/bin/env node\n \nexport default 1;', result.source);
    });

    it('returns uncommented source unchanged', () => {
        const source = 'export const value = 1;';

        assertEqual(source, stripComments(source).source);
    });

    it('returns source that still parses', () => {
        const source = 'export const value = /* comment */ 1;';
        const result = stripComments(source);
        const ast = parseJavaScript(result.source, {
            ecmaVersion: 'latest',
            sourceType: 'module',
        });

        assertEqual('Program', ast.type);
    });

    it('propagates Acorn syntax errors with a location', () => {
        const caught = catchError(() => stripComments('export const = 1;'));

        assert(caught, 'expected a syntax error');
        assertEqual('SyntaxError', caught.name);
        assertEqual(true, typeof caught.lineNumber === 'number');
        assertEqual(true, typeof caught.column === 'number');
    });
});

function importsOf(ast) {
    return ast.body.filter((node) => node.type === 'ImportDeclaration').map((node) => node.source.value);
}

function getLine(source, statement) {
    return source.split('\n').findIndex(line => line.includes(statement)) + 1;
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }

    return null;
}
