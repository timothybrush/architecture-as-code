import { describe, it, expect, vi } from 'vitest';
import type { StandardNodeDef } from '../../core/asset-types';
import { instantiateFromPattern, UnreadStandardError } from './pattern-instantiation';
import { patternStandardRefs } from '../../core/pattern-standards';

const node = (id: string) => ({
    type: 'object',
    properties: { 'unique-id': { const: id }, 'node-type': { const: 'service' }, name: { const: id } },
});

const relationship = (id: string) => ({
    type: 'object',
    properties: { 'unique-id': { const: id } },
});

const connects = (id: string, source: string, destination: string) => ({
    type: 'object',
    properties: {
        'unique-id': { const: id },
        'relationship-type': {
            properties: {
                connects: {
                    properties: {
                        source: { properties: { node: { const: source } } },
                        destination: { properties: { node: { const: destination } } },
                    },
                },
            },
        },
    },
});

const deployedIn = (id: string, container: string, nodes: string[]) => ({
    type: 'object',
    properties: {
        'unique-id': { const: id },
        'relationship-type': {
            properties: {
                'deployed-in': {
                    properties: {
                        container: { const: container },
                        nodes: { prefixItems: nodes.map((n) => ({ const: n })) },
                    },
                },
            },
        },
    },
});

const ids = (elements: any[]) => elements.map((element) => element['unique-id']);

describe('instantiateFromPattern', () => {
    it('instantiates a node declared in a prefixItems entry', () => {
        const arch = instantiateFromPattern({ properties: { nodes: { prefixItems: [node('gateway')] } } });

        expect(arch.nodes).toEqual([{ 'unique-id': 'gateway', 'node-type': 'service', name: 'gateway' }]);
    });

    it('takes the first alternative of a prefixItems entry', () => {
        const arch = instantiateFromPattern({
            properties: { nodes: { prefixItems: [{ oneOf: [node('postgres'), node('mysql')] }] } },
        });

        expect(ids(arch.nodes)).toEqual(['postgres']);
    });

    it('skips an alternative it cannot build and takes the next one', () => {
        // A bare $ref pins nothing, so taking it literally left the position empty while the
        // relationships that name it were still built.
        const arch = instantiateFromPattern({
            properties: { nodes: { prefixItems: [{ oneOf: [{ $ref: 'core.json#/defs/node' }, node('cache')] }] } },
        });

        expect(ids(arch.nodes)).toEqual(['cache']);
    });

    it('returns empty arrays for a pattern that declares nothing', () => {
        expect(instantiateFromPattern({})).toEqual({ nodes: [], relationships: [] });
    });

    describe('choosing a relationship that fits the nodes it built', () => {
        it('takes the alternative whose endpoints were built, not the first one', () => {
            // The node catalogue offers cache or queue and the picker builds cache. Taking the
            // first relationship names queue, which is not there, and the canvas cannot draw it.
            const arch = instantiateFromPattern({
                properties: {
                    nodes: { prefixItems: [node('gateway'), { oneOf: [node('cache'), node('queue')] }] },
                    relationships: {
                        prefixItems: [{
                            oneOf: [
                                connects('gateway-connects-queue', 'gateway', 'queue'),
                                connects('gateway-connects-cache', 'gateway', 'cache'),
                            ],
                        }],
                    },
                },
            });

            expect(ids(arch.nodes)).toEqual(['gateway', 'cache']);
            expect(ids(arch.relationships)).toEqual(['gateway-connects-cache']);
        });

        it('reads the endpoints of a deployed-in relationship too', () => {
            const arch = instantiateFromPattern({
                properties: {
                    nodes: { prefixItems: [node('k8s'), { oneOf: [node('cache'), node('queue')] }] },
                    relationships: {
                        prefixItems: [{
                            oneOf: [deployedIn('in-k8s', 'k8s', ['queue']), deployedIn('in-k8s', 'k8s', ['cache'])],
                        }],
                    },
                },
            });

            expect(arch.relationships[0]['relationship-type']['deployed-in'].nodes).toEqual(['cache']);
        });

        it('falls back to the first alternative when none of them fit', () => {
            // A pattern that offers no coherent combination. The position still holds a
            // relationship, so the author sees what the pattern asked for rather than nothing.
            const arch = instantiateFromPattern({
                properties: {
                    nodes: { prefixItems: [node('gateway')] },
                    relationships: {
                        prefixItems: [{
                            oneOf: [
                                connects('gateway-connects-queue', 'gateway', 'queue'),
                                connects('gateway-connects-cache', 'gateway', 'cache'),
                            ],
                        }],
                    },
                },
            });

            expect(ids(arch.relationships)).toEqual(['gateway-connects-queue']);
        });

        it('skips a relationship that has no type', () => {
            const arch = instantiateFromPattern({
                properties: { relationships: { prefixItems: [relationship('standalone')] } },
            });

            expect(ids(arch.relationships)).toEqual([]);
        });
    });

    describe('items catalogues', () => {
        // A catalogue is what an architecture MAY add, none of it required — see
        // PATTERN-DECISIONS.md. `calm generate` builds no member that a decision does not name,
        // and the picker holds the same line rather than choosing one on the author's behalf.
        it('builds nothing from a node catalogue', () => {
            const arch = instantiateFromPattern({
                properties: { nodes: { prefixItems: [node('gateway')], items: { oneOf: [node('cache'), node('queue')] } } },
            });

            expect(ids(arch.nodes)).toEqual(['gateway']);
        });

        it('builds nothing from a relationship catalogue', () => {
            const arch = instantiateFromPattern({
                properties: { relationships: { items: { oneOf: [relationship('gateway-connects-cache')] } } },
            });

            expect(arch.relationships).toEqual([]);
        });

        it('builds nothing from an items schema that declares a node directly', () => {
            const arch = instantiateFromPattern({
                properties: { nodes: { prefixItems: [node('gateway')], items: node('cache') } },
            });

            expect(ids(arch.nodes)).toEqual(['gateway']);
        });
    });

    describe('standard node resolution via definition-id', () => {
        const hubStdNode: StandardNodeDef = {
            id: 'service',
            name: 'Service',
            controls: {
                'Resiliency Tier': {
                    description: 'Recovery time commitments',
                    requirements: [{ 'requirement-url': 'platform:controls:resiliency-tier' }],
                },
            },
            nodeType: 'service',
            namespace: 'OSS-NY-Demo',
            sha: 'ecab061',
        };

        const localStdNode: StandardNodeDef = {
            id: 'database',
            name: 'Database',
            controls: {
                'Data Classification': {
                    description: 'Highest data classification',
                    requirements: [{ 'requirement-url': 'controls/security/data-classification.json' }],
                },
            },
            nodeType: 'database',
        };

        const nodeWithDefId = (id: string, defId: string) => ({
            type: 'object',
            properties: {
                'unique-id': { const: id },
                'node-type': { const: 'service' },
                name: { const: id },
                'definition-id': { const: defId },
            },
        });

        it('copies controls from a Hub standard node and upgrades definition-id to a versioned CURIE', () => {
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', 'OSS-NY-Demo:standards:service')] } } },
                [hubStdNode],
            );

            expect(arch.nodes[0]['definition-id']).toBe('OSS-NY-Demo:standards:service@ecab061');
            expect(arch.nodes[0].controls).toHaveProperty('Resiliency Tier');
            expect(arch.nodes[0].controls['Resiliency Tier'].requirements[0]['requirement-url']).toBe('platform:controls:resiliency-tier');
        });

        it('does not seed config — enrichment handles that', () => {
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', 'OSS-NY-Demo:standards:service')] } } },
                [hubStdNode],
            );

            const req = arch.nodes[0].controls['Resiliency Tier'].requirements[0];
            expect(req.config).toBeUndefined();
        });

        it('keeps the file name as definition-id for a local node definition', () => {
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('db', 'database')] } } },
                [localStdNode],
            );

            expect(arch.nodes[0]['definition-id']).toBe('database');
            expect(arch.nodes[0].metadata).toBeUndefined();
            expect(arch.nodes[0].controls).toHaveProperty('Data Classification');
        });

        it('writes the key into a list of metadata, so that a save keeps it', () => {
            const schema = nodeWithDefId('db', 'OSS-NY-Demo:standards:42');
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [{ ...schema, properties: { ...schema.properties, metadata: { const: [{ cost: 'x' }] } } }] } } },
                [{ ...hubStdNode, id: '42' }],
            );

            expect(JSON.parse(JSON.stringify(arch)).nodes[0].metadata).toEqual([{ cost: 'x', 'source-standard-node': '42' }]);
        });

        it('matches a CURIE definition-id using namespace and id', () => {
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', 'OSS-NY-Demo:standards:service')] } } },
                [hubStdNode],
            );

            expect(arch.nodes[0]['definition-id']).toBe('OSS-NY-Demo:standards:service@ecab061');
            expect(arch.nodes[0].controls).toHaveProperty('Resiliency Tier');
        });

        it('prefers the untagged standard when a CURIE is shared', () => {
            const dev = { ...hubStdNode, tags: { variant: 'dev' }, sha: 'dev-sha', controls: { 'Dev Control': { description: 'dev', requirements: [] } } };
            const plain = { ...hubStdNode, tags: undefined };
            const otherNamespace = { ...hubStdNode, namespace: 'TeamB', tags: undefined };

            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', 'OSS-NY-Demo:standards:service')] } } },
                [dev, plain, otherNamespace],
            );

            expect(arch.nodes[0].controls).toHaveProperty('Resiliency Tier');
            expect(arch.nodes[0]['definition-id']).toBe('OSS-NY-Demo:standards:service@ecab061');
        });

        const dev = { ...hubStdNode, hubId: 'team/service.dev', tags: { path: 'team', variant: 'dev' }, sha: 'dev-sha', controls: { 'Dev Control': { description: 'dev', requirements: [] } } };

        it.each([
            ['OSS-NY-Demo:standards:service?path=team&variant=dev', 'Dev Control'],
            ['OSS-NY-Demo:standards:service', 'Resiliency Tier'],
        ])('takes the Standard that %s names, and writes its query', (defId, control) => {
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', defId)] } } },
                [dev, hubStdNode],
            );

            expect(Object.keys(arch.nodes[0].controls)).toEqual([control]);
            expect(arch.nodes[0]['definition-id']).toBe(control === 'Dev Control'
                ? 'OSS-NY-Demo:standards:service@dev-sha?path=team&variant=dev'
                : 'OSS-NY-Demo:standards:service@ecab061');
            expect(arch.nodes[0].metadata).toBeUndefined();
        });

        it.each([
            ['only the untagged file', [hubStdNode]],
            ['other files', [hubStdNode, dev]],
        ])('leaves a reference whose query names no listed file, with %s', (_name, listed) => {
            const id = 'OSS-NY-Demo:standards:service?path=gone';
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', id)] } } },
                listed,
            );

            expect(arch.nodes[0]['definition-id']).toBe(id);
            expect(arch.nodes[0].controls).toBeUndefined();
        });

        it('leaves a root-only link as it is when only a file in a folder, with a variant, has the name', () => {
            const id = 'OSS-NY-Demo:standards:service?path=&variant=';
            const result = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', id)] } } },
                [dev],
            );
            expect(result.nodes[0]['definition-id']).toBe(id);
            expect(result.nodes[0].controls).toBeUndefined();
        });

        it('takes a file that a variant alone names', () => {
            const variant = { ...dev, tags: { variant: 'dev' } };
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', 'OSS-NY-Demo:standards:service?variant=dev')] } } },
                [hubStdNode, variant],
            );

            expect(Object.keys(arch.nodes[0].controls)).toEqual(['Dev Control']);
        });

        it('reads an @ in the query of a reference with no version', () => {
            const odd = { ...dev, tags: { path: 'a@b' } };
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', 'OSS-NY-Demo:standards:service?path=a@b')] } } },
                [odd],
            );

            expect(Object.keys(arch.nodes[0].controls)).toEqual(['Dev Control']);
        });

        it('leaves a pinned version that has a query', () => {
            const id = 'OSS-NY-Demo:standards:service@v1?path=team';
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', id)] } } },
                [hubStdNode],
            );

            expect(arch.nodes[0]['definition-id']).toBe(id);
        });

        it('does not match a CURIE from a different namespace', () => {
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', 'TeamB:standards:service')] } } },
                [hubStdNode],
            );

            expect(arch.nodes[0]['definition-id']).toBe('TeamB:standards:service');
            expect(arch.nodes[0].controls).toBeUndefined();
        });

        it('does not match a CURIE with a non-standards type', () => {
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', 'OSS-NY-Demo:controls:service')] } } },
                [hubStdNode],
            );

            expect(arch.nodes[0]['definition-id']).toBe('OSS-NY-Demo:controls:service');
            expect(arch.nodes[0].controls).toBeUndefined();
        });

        it('preserves a pinned version and skips resolution', () => {
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', 'OSS-NY-Demo:standards:service@v1')] } } },
                [hubStdNode],
            );

            expect(arch.nodes[0]['definition-id']).toBe('OSS-NY-Demo:standards:service@v1');
            expect(arch.nodes[0].controls).toBeUndefined();
        });

        it('leaves a node unchanged when no standard node matches', () => {
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', 'unknown-type')] } } },
                [hubStdNode],
            );

            expect(arch.nodes[0]['definition-id']).toBe('unknown-type');
            expect(arch.nodes[0].controls).toBeUndefined();
        });

        it('works without standardNodes (backward compatible)', () => {
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', 'service')] } } },
            );

            expect(arch.nodes[0]['definition-id']).toBe('service');
            expect(arch.nodes[0].controls).toBeUndefined();
        });

        it('skips Hub standard nodes with numeric-only ids', () => {
            const numericNode: StandardNodeDef = { ...hubStdNode, id: '42' };
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', 'OSS-NY-Demo:standards:42')] } } },
                [numericNode],
            );

            expect(arch.nodes[0]['definition-id']).toBeUndefined();
            expect(arch.nodes[0].metadata).toEqual({ 'source-standard-node': '42' });
        });

        it('merges pattern-level controls on top of standard node controls', () => {
            const nodeSchema = {
                type: 'object',
                properties: {
                    'unique-id': { const: 'gw' },
                    'node-type': { const: 'service' },
                    name: { const: 'Gateway' },
                    'definition-id': { const: 'OSS-NY-Demo:standards:service' },
                    controls: {
                        const: {
                            'Custom Control': {
                                description: 'Pattern-specific',
                                requirements: [{ 'requirement-url': 'custom:controls:thing' }],
                            },
                        },
                    },
                },
            };
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeSchema] } } },
                [hubStdNode],
            );

            expect(arch.nodes[0].controls).toHaveProperty('Resiliency Tier');
            expect(arch.nodes[0].controls).toHaveProperty('Custom Control');
            expect(arch.nodes[0].controls['Custom Control'].description).toBe('Pattern-specific');
        });

        it('pattern const values for name take precedence over standard node name', () => {
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', 'OSS-NY-Demo:standards:service')] } } },
                [hubStdNode],
            );

            expect(arch.nodes[0].name).toBe('gw');
            expect(arch.nodes[0]['node-type']).toBe('service');
        });

        it('resolves a bare id to the local file, never to a Hub Standard of that name', () => {
            const localDup: StandardNodeDef = { ...localStdNode, id: 'service', controls: { 'Local Only': { description: 'local' } } };
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', 'service')] } } },
                [localDup, hubStdNode],
            );

            expect(arch.nodes[0]['definition-id']).toBe('service');
            expect(arch.nodes[0].controls).toEqual({ 'Local Only': { description: 'local' } });
        });

        it('leaves a bare id that only a Hub Standard has', () => {
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', 'service')] } } },
                [hubStdNode],
            );

            expect(arch.nodes[0]['definition-id']).toBe('service');
            expect(arch.nodes[0].controls).toBeUndefined();
        });

        it('copies the controls of a node that has only the older key, and keeps the key', () => {
            const schema = nodeWithDefId('db', 'unused');
            const { 'definition-id': _unused, ...properties } = schema.properties;
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [{ ...schema, properties: { ...properties, metadata: { const: { 'source-standard-node': 'database' } } } }] } } },
                [localStdNode],
            );

            expect(arch.nodes[0].controls).toHaveProperty('Data Classification');
            expect(arch.nodes[0].metadata).toEqual({ 'source-standard-node': 'database' });
            expect(arch.nodes[0]).not.toHaveProperty('definition-id');
        });

        it('takes a file name with an @ as a local name, not as a pinned version', () => {
            const arch = instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('db', 'data@eu')] } } },
                [{ ...localStdNode, id: 'data@eu' }],
            );

            expect(arch.nodes[0].controls).toHaveProperty('Data Classification');
        });

        it('does not mutate the original standard node controls', () => {
            const controlsBefore = JSON.stringify(hubStdNode.controls);
            instantiateFromPattern(
                { properties: { nodes: { prefixItems: [nodeWithDefId('gw', 'OSS-NY-Demo:standards:service')] } } },
                [hubStdNode],
            );

            expect(JSON.stringify(hubStdNode.controls)).toBe(controlsBefore);
        });

        it('resolves standard nodes for multiple nodes independently', () => {
            const arch = instantiateFromPattern(
                {
                    properties: {
                        nodes: {
                            prefixItems: [
                                nodeWithDefId('gw', 'OSS-NY-Demo:standards:service'),
                                nodeWithDefId('db', 'database'),
                            ],
                        },
                    },
                },
                [hubStdNode, localStdNode],
            );

            expect(arch.nodes[0]['definition-id']).toBe('OSS-NY-Demo:standards:service@ecab061');
            expect(arch.nodes[0].controls).toHaveProperty('Resiliency Tier');
            expect(arch.nodes[1]['definition-id']).toBe('database');
            expect(arch.nodes[1].controls).toHaveProperty('Data Classification');
        });
    });
});

describe('instantiateFromPattern with a Standard', () => {
    const url = 'https://hub.example.com/calm/namespaces/acme/standards/payments/versions/1.0.0';
    const definitionId = 'acme:standards:payments@1.0.0';
    const standard = (extra: Record<string, unknown> = {}) => new Map([[url, {
        definitionId,
        node: {
            'unique-id': 'payments', 'node-type': 'service', name: 'Payments', description: 'Takes payments', owner: 'team',
            interfaces: [{ 'unique-id': 'https', port: 443 }], ...extra,
        },
    }]]);
    const position = (properties?: Record<string, unknown>) => ({ allOf: [{ $ref: url }], ...(properties ? { properties } : {}) });
    const apply = (prefixItems: unknown[], options = { standards: standard() }, relationships: unknown[] = []) =>
        instantiateFromPattern({ properties: { nodes: { prefixItems }, relationships: { prefixItems: relationships } } }, [], 'p', options);

    it.each([[{ $ref: url }], [position()]])('builds the node from the default of the Standard', (entry) => {
        const [built] = apply([entry]).nodes;

        expect(built).toMatchObject({ 'node-type': 'service', name: 'Payments', owner: 'team', 'definition-id': definitionId });
        expect(built['unique-id']).toBe('p-node-1');
    });

    it('puts the values that the pattern fixes on the node, and not the types', () => {
        const [built] = apply([position({
            'unique-id': { const: 'pay' }, name: { const: 'Card payments' }, description: { type: 'string' }, tier: { type: 'integer' },
        })]).nodes;

        expect(built).toMatchObject({ 'unique-id': 'pay', name: 'Card payments', description: 'Takes payments', tier: -1 });
    });

    it('keeps the controls of the Standard beside those of the pattern', () => {
        const control = (ref: string) => ({ description: 'd', requirements: [{ 'requirement-url': ref, config: {} }] });
        const [built] = apply(
            [position({ controls: { properties: { b: { const: control('b') } } } })],
            { standards: standard({ controls: { a: control('a') } }) },
        ).nodes;

        expect(Object.keys(built.controls)).toEqual(['a', 'b']);
    });

    it('drops the old keys of the default', () => {
        const [built] = apply([{ $ref: url }], {
            standards: standard({ 'definition-id': 'x', metadata: { 'standard-node-type': 't', 'source-standard-node': 's' } }),
        }).nodes;

        expect(built['definition-id']).toBe(definitionId);
        expect(built).not.toHaveProperty('metadata');
    });

    it('gives two nodes of one Standard their own interface IDs, and moves the relationship', () => {
        const end = (node: string) => ({ const: { node, interfaces: ['https'] } });
        const arch = apply(
            [position({ 'unique-id': { const: 'a' } }), position({ 'unique-id': { const: 'b' } })],
            { standards: standard() },
            [{ properties: { 'unique-id': { const: 'r' }, 'relationship-type': { properties: { connects: { properties: { source: end('a'), destination: end('b') } } } } } }],
        );

        const [first, second] = arch.nodes.map((n: any) => n.interfaces[0]['unique-id']);
        expect(first).toBe('https');
        expect(second).not.toBe('https');
        const { source, destination } = arch.relationships[0]['relationship-type'].connects;
        expect([source.interfaces, destination.interfaces]).toEqual([[first], [second]]);
    });

    it('does not use an interface ID of the document', () => {
        const document = { nodes: [{ 'unique-id': 'other', interfaces: [{ 'unique-id': 'https' }] }] };
        const [built] = apply([{ $ref: url }], { standards: standard(), document } as never).nodes;
        expect(built.interfaces[0]['unique-id']).not.toBe('https');
    });

    it('refuses a pattern whose Standard cannot be read, also where it has properties', () => {
        expect(() => apply([position({ 'unique-id': { const: 'pay' } })], { standards: new Map() })).toThrow(UnreadStandardError);
    });

    it('keeps the values of the Standard that the pattern only types, at any depth', () => {
        const [built] = apply([position({
            interfaces: { prefixItems: [{ properties: { 'unique-id': { const: 'https' }, port: { type: 'integer' } } }] },
            metadata: { properties: { tier: { type: 'integer' }, zone: { const: 'b' } } },
            controls: { properties: { a: { type: 'object' } } },
            'definition-id': { type: 'string' },
        })], { standards: standard({ interfaces: [{ 'unique-id': 'https', port: 443 }, { 'unique-id': 'grpc' }], metadata: { tier: 1, zone: 'a' }, controls: { a: { description: 'd' } } }) }).nodes;

        expect(built.interfaces).toEqual([{ 'unique-id': 'https', port: 443 }, { 'unique-id': 'grpc' }]);
        expect(built.metadata).toEqual({ tier: 1, zone: 'b' });
        expect(built.controls).toEqual({ a: { description: 'd' } });
        expect(built['definition-id']).toBe(definitionId);
    });

    it('takes what the pattern fixes with default, and adds an interface that the Standard lacks', () => {
        const [built] = apply([position({
            owner: { default: 'other' },
            'definition-id': { const: 'fixed' },
            interfaces: { prefixItems: [{ properties: { 'unique-id': { const: 'admin' }, port: { const: 9 } } }] },
        })]).nodes;

        expect(built).toMatchObject({ owner: 'other', 'definition-id': 'fixed' });
        // The position that the pattern gives, then the other interfaces of the Standard
        expect(built.interfaces).toEqual([{ 'unique-id': 'admin', port: 9 }, { 'unique-id': 'https', port: 443 }]);
    });

    it('moves the style of an old default', () => {
        const [built] = apply([{ $ref: url }], { standards: standard({ metadata: { 'standard-node-style': { background: '#000000' } } }) }).nodes;
        expect(built.metadata).toEqual({ _style: { background: '#000000' } });
    });

    it('does not use an interface ID that another position of the pattern has', () => {
        const arch = apply([{ properties: { 'unique-id': { const: 'x' }, interfaces: { const: [{ 'unique-id': 'https' }] } } }, position()]);
        expect(arch.nodes[1].interfaces[0]['unique-id']).not.toBe('https');
    });

    it.each([{ type: 'object' }, { type: 'integer' }, { const: 5 }])('takes a pattern whose interfaces are %j', (interfaces) => {
        expect(() => apply([{ properties: { 'unique-id': { const: 'x' }, interfaces } }])).not.toThrow();
    });

    it('names the interfaces that a node of the document has, when the pattern is applied again', () => {
        const end = (node: string) => ({ const: { node, interfaces: ['https'] } });
        const prefixItems = [position({ 'unique-id': { const: 'a' } }), position({ 'unique-id': { const: 'b' } })];
        const relationships = [{ properties: { 'unique-id': { const: 'r' }, 'relationship-type': { properties: { connects: { properties: { source: end('a'), destination: end('b') } } } } } }];
        const first = apply(prefixItems, { standards: standard() }, relationships);

        const again = apply(prefixItems, { standards: standard(), document: { nodes: first.nodes } } as never, relationships);

        expect(again.relationships).toEqual(first.relationships);
        expect(again.nodes.map((n: any) => n.interfaces)).toEqual(first.nodes.map((n: any) => n.interfaces));
    });

    const second = 'https://hub.example.com/calm/namespaces/acme/standards/logging/versions/1.0.0';
    const both = (first: Record<string, unknown>, other: Record<string, unknown>) => new Map([
        ...standard(first), [second, { definitionId: 'acme:standards:logging@1.0.0', node: { 'node-type': 'service', ...other } }],
    ]);

    it('refuses when one of two Standards in an allOf cannot be read', () => {
        expect(() => apply([{ allOf: [{ $ref: url }, { $ref: second }] }])).toThrow(UnreadStandardError);
    });

    it('combines two Standards of one node, and keeps the value of the first', () => {
        const control = (config: object, url = 'r') => ({ description: 'd', requirements: [{ 'requirement-url': url, ...config }] });
        const standards = both(
            { controls: { a: control({ 'config-url': 'c.json' }) }, metadata: { tier: 1 } },
            {
                name: 'Logging', retention: 7, interfaces: [{ 'unique-id': 'https', port: 1, protocol: 'TLS' }, { 'unique-id': 'logs' }],
                controls: { a: control({ config: {} }), b: control({ config: {} }, 'b') }, metadata: [{ zone: 'x' }],
            },
        );
        const [built] = apply([{ allOf: [{ $ref: url }, { $ref: second }] }], { standards }).nodes;

        expect(built).toMatchObject({ name: 'Payments', retention: 7, 'definition-id': definitionId });
        expect(built.interfaces).toEqual([{ 'unique-id': 'https', port: 443, protocol: 'TLS' }, { 'unique-id': 'logs' }]);
        expect(built.controls).toEqual({ a: control({ 'config-url': 'c.json' }), b: control({ config: {} }, 'b') });
        expect(built.metadata).toEqual([{ tier: 1 }, { zone: 'x' }]);
    });

    it('refuses two Standards of one node that have different node types', () => {
        const standards = both({}, { 'node-type': 'database' });
        expect(() => apply([{ allOf: [{ $ref: url }, { $ref: second }] }], { standards })).toThrow('different node types');
    });

    it('keeps a fixed value that a later part of the allOf only types', () => {
        const interfaces = (port: object) => ({ prefixItems: [{ properties: { 'unique-id': { const: 'https' }, port } }] });
        const [built] = apply([{ allOf: [
            { $ref: url },
            { properties: { name: { const: 'Card payments' }, interfaces: interfaces({ const: 8443 }) } },
            { properties: { name: { type: 'string' }, interfaces: interfaces({ type: 'integer' }) } },
        ] }]).nodes;

        expect(built.name).toBe('Card payments');
        expect(built.interfaces).toEqual([{ 'unique-id': 'https', port: 8443 }]);
    });

    it.each([
        ['a Standard', 0],
        ['a node without one, where the Standard cannot be read', 1],
    ])('applies what is written beside a oneOf to %s', (_name, which) => {
        const entry = {
            properties: { 'unique-id': { const: 'fixed' }, name: { const: 'Fixed name' } },
            oneOf: [{ $ref: url }, { properties: { 'node-type': { const: 'database' } } }],
        };
        const [built] = apply([entry], { standards: which === 0 ? standard() : new Map() }).nodes;

        expect(built).toMatchObject({ 'unique-id': 'fixed', name: 'Fixed name', 'node-type': which === 0 ? 'service' : 'database' });
    });

    it('asks for a Standard that is written beside a oneOf', () => {
        const pattern = { properties: { nodes: { prefixItems: [{ allOf: [{ $ref: url }], oneOf: [{ $ref: second }] }] } } };
        expect(patternStandardRefs(pattern)).toEqual([url, second]);
    });

    it('gives a position without a fixed ID the interface that is there', () => {
        const [built] = apply([position({ interfaces: { prefixItems: [{ properties: { port: { const: 9 } } }] } })]).nodes;
        expect(built.interfaces).toEqual([{ 'unique-id': 'https', port: 9 }]);
    });

    const toHttps = [{ properties: { 'unique-id': { const: 'r' }, 'relationship-type': { properties: { connects: { const: { source: { node: 'a', interfaces: ['https'] }, destination: { node: 'a' } } } } } } }];
    const withAdmin = (relationships: unknown[] = []) => ({
        standards: standard(),
        document: { nodes: [{ 'unique-id': 'a', interfaces: [{ 'unique-id': 'admin', port: 9 }] }], relationships },
    });

    it('refuses a connection to an interface that the node of the document does not have', () => {
        expect(() => apply([position({ 'unique-id': { const: 'a' } })], withAdmin() as never, toHttps))
            .toThrow('the interface "https" of the node "a"');
    });

    it.each([
        ['nothing connects to the interface', [], []],
        ['the document has the connection already', toHttps, [{ 'unique-id': 'r' }]],
    ])('applies to a node without the interface when %s', (_name, relationships, existing) => {
        expect(() => apply([position({ 'unique-id': { const: 'a' } })], withAdmin(existing) as never, relationships)).not.toThrow();
    });

    it('finds each interface again when two have almost the same ID', () => {
        const standards = standard({ interfaces: [{ 'unique-id': 'db_port' }, { 'unique-id': 'db-port' }] });
        const end = (node: string) => ({ const: { node, interfaces: ['db-port'] } });
        const prefixItems = [position({ 'unique-id': { const: 'a' } }), position({ 'unique-id': { const: 'b' } })];
        const relationships = [{ properties: { 'unique-id': { const: 'r' }, 'relationship-type': { properties: { connects: { properties: { source: end('a'), destination: end('b') } } } } } }];
        const first = apply(prefixItems, { standards }, relationships);

        const again = apply(prefixItems, { standards, document: { nodes: first.nodes } } as never, relationships);

        expect(again.relationships).toEqual(first.relationships);
    });

    it('finds a copy again by the ID that it was given, not by the ID in the Standard', () => {
        const standards = standard({ interfaces: [{ 'unique-id': 'https' }, { 'unique-id': 'https-1' }] });
        const prefixItems = [
            { properties: { 'unique-id': { const: 'other' }, interfaces: { const: [{ 'unique-id': 'https' }] } } },
            position({ 'unique-id': { const: 'a' } }),
        ];
        const relationships = [{ properties: { 'unique-id': { const: 'r' }, 'relationship-type': { properties: { connects: { const: {
            source: { node: 'a', interfaces: ['https'] }, destination: { node: 'a', interfaces: ['https-1'] },
        } } } } } }];
        const first = apply(prefixItems, { standards }, relationships);

        const again = apply(prefixItems, { standards, document: { nodes: first.nodes } } as never, relationships);

        expect(again.relationships).toEqual(first.relationships);
    });

    it('takes each position that a later part of the allOf declares', () => {
        const interfaces = (...ids: string[]) => ({ properties: { interfaces: { prefixItems: ids.map((id) => ({ properties: { 'unique-id': { const: id } } })) } } });
        const [built] = apply([{ allOf: [{ $ref: url }, interfaces('a'), interfaces('a', 'b')] }]).nodes;
        expect(built.interfaces.map((iface: any) => iface['unique-id'])).toEqual(['a', 'b', 'https']);
    });

    it('combines a `config` and a `config-url` of what is not a requirement', () => {
        const standards = both({ interfaces: [{ 'unique-id': 'x', config: 1 }] }, { interfaces: [{ 'unique-id': 'x', 'config-url': 'c' }] });
        const [built] = apply([{ allOf: [{ $ref: url }, { $ref: second }] }], { standards }).nodes;
        expect(built.interfaces).toEqual([{ 'unique-id': 'x', config: 1, 'config-url': 'c' }]);
    });

    it('keeps an ID that the pattern leaves open, and names it in the connection', () => {
        const arch = apply(
            [position({ 'unique-id': { const: 'a' }, interfaces: { prefixItems: [{}, { properties: { 'unique-id': { type: 'string' }, port: { const: 9 } } }] } })],
            { standards: standard() },
            [{ properties: { 'unique-id': { const: 'r' }, 'relationship-type': { properties: { connects: { const: { source: { node: 'a', interfaces: ['[[PLACEHOLDER]]'] }, destination: { node: 'a' } } } } } } }],
        );

        const open = arch.nodes[0].interfaces[1]['unique-id'];
        expect(open).not.toContain('PLACEHOLDER');
        expect(arch.relationships[0]['relationship-type'].connects.source.interfaces).toEqual([open]);
    });

    it('applies what is written beside a oneOf where no choice names a Standard', () => {
        const [built] = apply([{ properties: { 'unique-id': { const: 'db' } }, oneOf: [{ properties: { 'node-type': { const: 'database' } } }] }]).nodes;
        expect(built).toMatchObject({ 'unique-id': 'db', 'node-type': 'database' });
    });

    it('refuses a destination end that names an interface which the node does not have', () => {
        const relationships = [{ properties: { 'unique-id': { const: 'r' }, 'relationship-type': { properties: { connects: { const: { source: { node: 'a' }, destination: { node: 'a', interfaces: ['https'] } } } } } } }];
        expect(() => apply([position({ 'unique-id': { const: 'a' } })], withAdmin() as never, relationships)).toThrow('no such interface');
    });

    it('gives a position without a fixed ID an interface that no other position takes', () => {
        const [built] = apply(
            [position({ interfaces: { prefixItems: [{ properties: { 'unique-id': { const: 'grpc' } } }, { properties: { port: { const: 9 } } }] } })],
            { standards: standard({ interfaces: [{ 'unique-id': 'https' }, { 'unique-id': 'grpc' }] }) },
        ).nodes;
        expect(built.interfaces).toEqual([{ 'unique-id': 'grpc' }, { 'unique-id': 'https', port: 9 }]);
    });

    it('keeps the config of the first Standard, and no config-url beside it', () => {
        const control = (value: object) => ({ a: { description: 'd', requirements: [{ 'requirement-url': 'r', ...value }] } });
        const standards = both({ controls: control({ config: { n: 1 } }) }, { controls: control({ 'config-url': 'c.json' }) });
        const [built] = apply([{ allOf: [{ $ref: url }, { $ref: second }] }], { standards }).nodes;
        expect(built.controls).toEqual(control({ config: { n: 1 } }));
    });

    it('reads a Standard once, however often a position names it', () => {
        const clone = vi.spyOn(globalThis, 'structuredClone');
        try {
            apply([{ allOf: [{ $ref: url }, { $ref: url }, { $ref: url }] }]);
            expect(clone).toHaveBeenCalledTimes(1);
        } finally {
            clone.mockRestore();
        }
    });

    it('takes the next alternative when a Standard cannot be read', () => {
        const [built] = apply([{ oneOf: [{ $ref: url }, { properties: { 'unique-id': { const: 'other' } } }] }], { standards: new Map() }).nodes;
        expect(built['unique-id']).toBe('other');
    });

    it('refuses a position that exists only in a Standard that cannot be read', () => {
        expect(() => apply([{ $ref: url }], { standards: new Map() })).toThrow(UnreadStandardError);
    });
});
