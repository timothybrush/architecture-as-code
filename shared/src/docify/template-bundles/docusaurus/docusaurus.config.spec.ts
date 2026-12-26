import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

// The config resolves the generated site's sidebars.js, so it is loaded with a stub require.
function loadConfig() {
    const module = { exports: {} as { markdown?: { format?: string } } };
    const stubRequire = Object.assign(() => ({}), { resolve: (path: string) => path });
    new Function('module', 'require', readFileSync(join(__dirname, 'docusaurus.config.js'), 'utf-8'))(module, stubRequire);
    return module.exports;
}

describe('docusaurus template bundle config', () => {
    it('renders the generated .md pages as plain Markdown, not MDX', () => {
        expect(loadConfig().markdown?.format).toBe('detect');
    });

    // With 'detect', an .mdx page would still be compiled as MDX.
    it('writes no .mdx page', () => {
        const bundle = JSON.parse(readFileSync(join(__dirname, 'index.json'), 'utf-8')) as { templates: { output: string }[] };
        expect(bundle.templates.map((t) => t.output).filter((output) => output.endsWith('.mdx'))).toEqual([]);
    });
});
