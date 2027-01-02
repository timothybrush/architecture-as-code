import { withMetadataKey } from '../transforms/metadata-key';
import { idPart } from '../transforms/fallback-ids';
import { identityHash } from '../../extension/services/control-curie';
import { isObject } from '../transforms/json-text';
import { findStandardNode as findCataloguedStandard } from '../../extension/services/standard-identity';
import type { StandardNodeDef } from '../../core/asset-types';
import { definitionLink, hubReference, isLocalDefinition, splitReference } from '../../core/definition-link';
import { alternativesOf, choicesOf, partsOf, standardRefs } from '../../core/pattern-standards';
import { idsIn } from '../../core/ids';
import { withoutTemplateKeys } from '../transforms/template-metadata';
import { migrateNodeStyle } from '../utils/standard-node-style';
import { newInterfaceIds } from '../transforms/canvas-edits';

/** A Standard that a pattern names with `$ref`, as the host read it. */
export interface PatternStandard {
    /** The `default` of the Standard. */
    node: Record<string, unknown>;
    definitionId: string;
}

/** Why the pattern is not applied. The message is for the user. */
export class PatternRefusal extends Error {}

/** A node of the pattern needs a Standard that could not be read. */
export class UnreadStandardError extends PatternRefusal {
    constructor() {
        super('a Standard that the pattern names could not be read. Connect to the CALM Hub that has it');
    }
}

export interface PatternOptions {
    /** The Standards that could be read, by the `$ref` that names them. */
    standards?: ReadonlyMap<string, PatternStandard>;
    /** The document that the pattern is applied to. It keeps the nodes that it has. */
    document?: { nodes?: unknown };
}

export function instantiateFromPattern(schema: unknown, standardNodes?: StandardNodeDef[], patternId = '', options: PatternOptions = {}): any {
    const p = schema as any;
    // An ID that the pattern does not fix comes from the item's place in it. To apply the pattern
    // again then gives the same ID, so the item is not added twice.
    const prefix = idPrefix(patternId);
    const newId = (kind: string, index: number) => `${prefix}-${kind}-${index + 1}`;
    // The IDs that the pattern left open, so that the references to them can follow
    const opened = { node: [] as string[], interface: [] as string[], relationship: [] as string[] };
    const open = (kind: keyof typeof opened, id: string) => {
        opened[kind].push(id);
        return id;
    };

    // Nodes whose interfaces come from a Standard, which two nodes can share
    const fromStandard: StandardInterfaces[] = [];
    const nodes = (p?.properties?.nodes?.prefixItems ?? [])
        .map((entry: any, index: number) => {
            const { node: n, standard } = buildNode(entry, options.standards);
            if (!n) return n;
            if (isUnfixed(n['unique-id'])) n['unique-id'] = open('node', newId('node', index));
            if (Array.isArray(n.interfaces)) {
                // New objects: a `const` of the pattern must not change
                n.interfaces = n.interfaces.map((iface: any, i: number) => (isObject(iface) && isUnfixed(iface['unique-id'])
                    ? { ...iface, 'unique-id': open('interface', `${newId('node', index)}-interface-${i + 1}`) }
                    : iface));
            }
            // After the open IDs, which the interfaces must keep
            if (standard) fromStandard.push({ node: n, ...standard, interfaces: n.interfaces });
            return n;
        })
        .filter(Boolean)
        .map((n: any) => {
            if (!n['node-type']) n['node-type'] = 'system';
            if (!n['name']) n['name'] = '[[PLACEHOLDER]]';
            return n;
        });

    if (standardNodes?.length) {
        for (const node of nodes) {
            resolveStandardNode(node, standardNodes);
        }
    }

    const { renamed, unknown } = separateInterfaceIds(nodes, fromStandard, options.document);

    const documentRelationships = (options.document as { relationships?: unknown } | undefined)?.relationships;
    const kept = new Set<unknown>((Array.isArray(documentRelationships) ? documentRelationships : []).map((r: any) => r?.['unique-id']));

    const built = new Set<string>(nodes.map((n: any) => n['unique-id']));
    const openNode = only(opened.node);
    const openInterface = only(opened.interface);
    const isBuilt = (id: string) => built.has(id) || (id === PLACEHOLDER && !!openNode);
    const relationships = (p?.properties?.relationships?.prefixItems ?? [])
        .map((entry: any, index: number) => {
            const r = firstBuildable(entry, (candidate) => endpointsOf(candidate).every(isBuilt));
            if (!r) return r;
            if (isUnfixed(r['unique-id'])) r['unique-id'] = open('relationship', newId('relationship', index));
            if (isObject(r['relationship-type'])) {
                // A relationship that the document has stays as it is there
                const added = !kept.has(r['unique-id']);
                r['relationship-type'] = Object.fromEntries(Object.entries(r['relationship-type'])
                    .map(([type, body]) => {
                        const filledBody = withReferences(body, openNode, openInterface);
                        if (added) requireKnownInterfaces(filledBody, unknown);
                        return [type, withRenamedInterfaces(filledBody, renamed)];
                    }));
            }
            return r;
        })
        // A relationship must have a type, and the pattern does not always fix one.
        .filter((r: any) => Object.keys(r?.['relationship-type'] ?? {}).length > 0);

    const openRelationship = only(opened.relationship);
    const flows = (p?.properties?.flows?.prefixItems ?? [])
        .map((entry: any, index: number) => {
            const flow = firstBuildable(entry);
            return flow && { ...flow, 'unique-id': isUnfixed(flow['unique-id']) ? newId('flow', index) : flow['unique-id'] };
        })
        .filter(Boolean)
        .map((flow: any) => ({
            ...flow,
            name: flow.name || '[[PLACEHOLDER]]',
            description: flow.description ?? '',
            transitions: Array.isArray(flow.transitions)
                ? flow.transitions.map((step: unknown) => withFields(step, {
                    'relationship-unique-id': (id) => filled(id, openRelationship),
                }))
                : flow.transitions ?? [],
        }));

    return { nodes, relationships, ...(flows.length > 0 ? { flows } : {}) };
}

/** What a node got from a Standard: its interfaces, and the interface IDs that the pattern itself fixes. */
interface FromStandard {
    interfaces: any[];
    fixedIds: Set<unknown>;
}
type StandardInterfaces = FromStandard & { node: any };

/**
 * The node of one position. Where a Standard is named, its `default` is the node, and the values that
 * the pattern fixes are put on it.
 */
function buildNode(entry: unknown, standards?: PatternOptions['standards']): { node: any; standard?: FromStandard } {
    let refusal: PatternRefusal | undefined;
    const choices = choicesOf(entry).map((layers) => ({ allOf: layers }));
    for (const declaration of choices) {
        const refs = [...new Set(standardRefs(declaration))];
        // The declarations that apply together: a value that one fixes stays, where another only types it
        const merged = partsOf(declaration).reduce(mergeSchemas, {}) as { properties?: Record<string, any> };
        if (refs.length === 0) {
            const node = instantiate(merged);
            if (node) return { node };
            continue;
        }
        const read = refs.map((ref) => standards?.get(ref));
        if (!read.every((standard) => !!standard)) {
            refusal ??= new UnreadStandardError();
            continue;
        }
        const defaults = read.map((standard) => {
            const node = structuredClone(standard!.node) as any;
            node.metadata = migrateNodeStyle(withoutTemplateKeys(node.metadata));
            return node;
        });
        if (new Set(defaults.map((node) => node['node-type']).filter(Boolean)).size > 1) {
            refusal ??= new PatternRefusal('the Standards that the pattern names for one node have different node types');
            continue;
        }
        const { 'unique-id': _id, 'definition-id': _definition, ...base } = defaults.reduce(combine) as any;
        if (base.metadata === undefined) delete base.metadata;
        const { 'definition-id': definition, ...properties }: Record<string, any> = merged.properties ?? {};
        const node: any = overlay(base, { properties });
        node['definition-id'] = definition?.const ?? definition?.default ?? read[0]!.definitionId;
        // A control that the pattern fixes whole does not remove the others of the Standard
        if (isObject(base.controls) && isObject(node.controls)) node.controls = { ...base.controls, ...node.controls };
        const fixedIds = new Set<unknown>((properties.interfaces?.prefixItems ?? []).map(fixedId).filter(Boolean));
        return { node, standard: Array.isArray(node.interfaces) ? { interfaces: node.interfaces, fixedIds } : undefined };
    }
    if (refusal) throw refusal;
    return { node: null };
}

const own = (value: object, key: string): unknown => (Object.prototype.hasOwnProperty.call(value, key) ? (value as any)[key] : undefined);

const keysOf = (a: object, b: object) => [...new Set([...Object.keys(a), ...Object.keys(b)])];

/** Two schemas that both apply, as one. Properties and positions of both are kept. */
function mergeSchemas(a: any, b: any): any {
    if (!isObject(a)) return b;
    if (!isObject(b)) return a;
    return Object.fromEntries(keysOf(a, b).map((key) => {
        const first: any = own(a, key);
        const second: any = own(b, key);
        if (second === undefined) return [key, first];
        if (key === 'properties' && isObject(first) && isObject(second)) {
            return [key, Object.fromEntries(keysOf(first, second).map((name) => [name, mergeSchemas(own(first, name), own(second, name))]))];
        }
        if (key === 'prefixItems' && Array.isArray(first) && Array.isArray(second)) {
            const length = Math.max(first.length, second.length);
            return [key, Array.from({ length }, (_, i) => mergeSchemas(first[i], second[i]))];
        }
        return [key, second];
    }));
}

/** Items of two lists that are one item: an interface, a requirement, or an equal value. */
function isSameItem(a: unknown, b: unknown): boolean {
    for (const key of ['unique-id', 'requirement-url']) {
        if (isObject(a) && isObject(b) && typeof a[key] === 'string' && a[key] === b[key]) return true;
    }
    return JSON.stringify(a) === JSON.stringify(b);
}

/** The defaults of two Standards as one node. Where both give a value, the first one's stays. */
function combine(a: unknown, b: unknown, key?: string | number): unknown {
    if (a === undefined) return b;
    if (b === undefined) return a;
    // `metadata` can be an object in one Standard and a list in the other
    if ((Array.isArray(a) && Array.isArray(b)) || (key === 'metadata' && (Array.isArray(a) || Array.isArray(b)))) {
        const result: unknown[] = [a].flat();
        for (const item of [b].flat()) {
            const at = result.findIndex((existing) => isSameItem(existing, item));
            if (at < 0) result.push(item);
            else result[at] = combine(result[at], item);
        }
        return result;
    }
    if (!isObject(a) || !isObject(b)) return a;
    // A requirement takes `config` or `config-url`, not both
    const requirement = 'requirement-url' in a;
    const other = requirement && 'config' in a ? 'config-url' : requirement && 'config-url' in a ? 'config' : undefined;
    return Object.fromEntries(keysOf(a, b).filter((name) => name !== other)
        .map((name) => [name, combine(own(a, name), own(b, name), name)]));
}

const fixedId = (schema: any): unknown => schema?.properties?.['unique-id']?.const;

/**
 * `base` with the values that `schema` fixes. A value that the schema only types stays as it is, and
 * one that `base` does not have gets a placeholder.
 */
function overlay(base: any, schema: any): unknown {
    if (schema.const !== undefined) return schema.const;
    if (schema.default !== undefined) return schema.default;
    if (schema.properties && (base === undefined || isObject(base))) {
        const result: Record<string, unknown> = { ...(base as Record<string, unknown> | undefined) };
        for (const [key, property] of Object.entries(schema.properties)) {
            if (!key.startsWith('$') && key !== 'type') result[key] = overlay(result[key], property);
        }
        return result;
    }
    if (schema.prefixItems && (base === undefined || Array.isArray(base))) {
        return inPositions((base ?? []) as any[], schema.prefixItems);
    }
    return base === undefined ? extractValue(schema) : base;
}

/**
 * `list` with an item in each position that the pattern declares, and the other items after them. A
 * position takes the item with its fixed ID, or, when it fixes none, the item that is there.
 */
function inPositions(list: any[], positions: any[]): unknown[] {
    const used = new Set<number>();
    const take = (at: number) => {
        if (at < 0 || at >= list.length) return undefined;
        used.add(at);
        return at;
    };
    const ids = positions.map(fixedId);
    const taken = ids.map((id) => (id === undefined ? undefined : take(list.findIndex((item) => item?.['unique-id'] === id))));
    ids.forEach((id, index) => {
        if (id !== undefined) return;
        taken[index] = take(used.has(index) ? list.findIndex((_, i) => !used.has(i)) : index);
    });
    return [
        ...positions.map((position, index) => overlay(taken[index] === undefined ? undefined : list[taken[index]!], position)),
        ...list.filter((_, index) => !used.has(index)),
    ];
}

/**
 * Gives the interfaces that come from a Standard IDs that no other item has, and returns the new IDs
 * by node. A node that the document has keeps its own interfaces, which the new IDs then name. An
 * interface is one of them only by its ID: that of the Standard, or the one that the canvas gives a copy.
 * `unknown` has, by node, those that the node of the document does not have.
 */
function separateInterfaceIds(nodes: any[], fromStandard: StandardInterfaces[], document?: PatternOptions['document']) {
    const existing = new Map<unknown, any>((Array.isArray(document?.nodes) ? document.nodes : []).map((n: any) => [n?.['unique-id'], n]));
    const taken = document ? idsIn(document) : new Set<string>();
    const own = new Map(fromStandard.map((item) => [item.node, item]));
    for (const node of nodes) {
        taken.add(node['unique-id']);
        for (const iface of Array.isArray(node.interfaces) ? node.interfaces : []) {
            const from = own.get(node);
            if (!from || from.fixedIds.has(iface?.['unique-id'])) taken.add(iface?.['unique-id']);
        }
    }
    const renamed = new Map<string, Map<string, string>>();
    const unknown = new Map<string, Set<unknown>>();
    for (const { node, interfaces, fixedIds } of fromStandard) {
        const kept = existing.get(node['unique-id']);
        let after: any[];
        if (kept) {
            const list: any[] = Array.isArray(kept.interfaces) ? kept.interfaces : [];
            const others = new Set(taken);
            for (const iface of list) others.delete(iface?.['unique-id']);
            const withId = (id: unknown) => list.find((other) => other?.['unique-id'] === id);
            // The IDs that the canvas gave the copies, made together as when the node was added
            const copies: any[] = newInterfaceIds(interfaces, node['unique-id'], others, true);
            after = interfaces.map((iface, i) => {
                const found = withId(copies[i]?.['unique-id']) ?? withId(iface?.['unique-id']);
                if (!found) unknown.set(node['unique-id'], (unknown.get(node['unique-id']) ?? new Set()).add(iface?.['unique-id']));
                return found ?? iface;
            });
        } else {
            after = interfaces.map((iface) => (fixedIds.has(iface?.['unique-id'])
                ? iface
                : newInterfaceIds([iface], node['unique-id'], taken, true)[0]));
        }
        node.interfaces = after;
        const changes = interfaces.flatMap((iface, i): [string, string][] =>
            (iface?.['unique-id'] === after[i]?.['unique-id'] ? [] : [[iface?.['unique-id'], after[i]?.['unique-id']]]));
        if (changes.length) renamed.set(node['unique-id'], new Map(changes));
    }
    return { renamed, unknown };
}

/** Refuses a relationship end that names an interface which the node of the document does not have. */
function requireKnownInterfaces(body: unknown, unknown: Map<string, Set<unknown>>): void {
    if (!isObject(body)) return;
    for (const end of [body.source, body.destination]) {
        if (!isObject(end) || !Array.isArray(end.interfaces)) continue;
        const id = end.interfaces.find((item) => unknown.get(end.node as string)?.has(item));
        if (id !== undefined) {
            throw new PatternRefusal(`a connection of the pattern uses the interface "${String(id)}" of the node "${String(end.node)}", and that node has no such interface. Add an interface with that ID to the node, then apply the pattern again`);
        }
    }
}

/** The body of a relationship type, where an end names an interface that got a new ID. */
function withRenamedInterfaces(body: unknown, renamed: Map<string, Map<string, string>>): unknown {
    const end = (value: unknown) => {
        const ids = isObject(value) ? renamed.get(value.node as string) : undefined;
        return ids ? withFields(value, { interfaces: (list) => (Array.isArray(list) ? list.map((id) => ids.get(id) ?? id) : list) }) : value;
    };
    return withFields(body, { source: end, destination: end });
}

/**
 * The start of the IDs that a pattern gives. An ID has no letters beyond ASCII, so a name that has
 * them gets a hash, to tell its IDs from those of another pattern.
 */
function idPrefix(patternId: string): string {
    const name = patternId.normalize('NFC').toLowerCase();
    // eslint-disable-next-line no-control-regex
    if (/^[\x00-\x7f]*$/.test(name)) return idPart(name) || 'pattern';
    const ascii = name.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    return `${ascii || 'pattern'}-${identityHash([name])}`;
}

const PLACEHOLDER = '[[PLACEHOLDER]]';

/** Whether the pattern leaves the ID open: it has none, or only the placeholder for some text. */
const isUnfixed = (id: unknown) => !id || id === PLACEHOLDER;

/** The one ID that an open reference can mean, or undefined when there are more, or none. */
const only = (ids: string[]) => (ids.length === 1 ? ids[0] : undefined);

const filled = (reference: unknown, id: string | undefined) => (id && reference === PLACEHOLDER ? id : reference);

const filledList = (references: unknown, id: string | undefined) => (Array.isArray(references)
    ? references.map((reference) => filled(reference, id))
    : references);

/** A copy of `value` with the given fields changed, where it has them. */
function withFields(value: unknown, changes: Record<string, (field: unknown) => unknown>): unknown {
    if (!isObject(value)) return value;
    return Object.fromEntries(Object.entries(value)
        .map(([key, field]) => [key, Object.prototype.hasOwnProperty.call(changes, key) ? changes[key]!(field) : field]));
}

/** The body of a relationship type, with its open references filled. */
function withReferences(body: unknown, nodeId: string | undefined, interfaceId: string | undefined): unknown {
    const node = (reference: unknown) => filled(reference, nodeId);
    const end = (value: unknown) => withFields(value, { node, interfaces: (list) => filledList(list, interfaceId) });
    return withFields(body, {
        actor: node,
        container: node,
        nodes: (list) => filledList(list, nodeId),
        source: end,
        destination: end,
    });
}

/**
 * The declaration a position is built from. Where it offers alternatives the first one that
 * builds wins, except that a relationship prefers an alternative naming only nodes already
 * built — the two catalogues are read separately, so the first of each can disagree and leave
 * a relationship pointing at a node that is not there.
 */
function firstBuildable(entry: any, prefer?: (built: any) => boolean): any {
    const candidates = alternativesOf(entry).map(instantiate).filter(Boolean);
    return (prefer && candidates.find(prefer)) || candidates[0] || null;
}

function instantiate(schema: any): any {
    return schema?.properties ? instantiateObject(schema.properties) : null;
}

/** The nodes a relationship names, across the four relationship types that name any. */
function endpointsOf(relationship: any): string[] {
    const type = relationship?.['relationship-type'] ?? {};
    const connects = type['connects'];
    const endpoints: unknown[] = [connects?.source?.node, connects?.destination?.node];

    for (const key of ['interacts', 'deployed-in', 'composed-of']) {
        const body = type[key];
        if (!body) continue;
        endpoints.push(body.actor, body.container, ...(Array.isArray(body.nodes) ? body.nodes : []));
    }

    return endpoints.filter((id): id is string => typeof id === 'string');
}

function instantiateObject(properties: Record<string, any>): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [key, schema] of Object.entries(properties)) {
        if (key.startsWith('$') || key === 'type') continue;
        result[key] = extractValue(schema);
    }
    return result;
}

function extractValue(schema: any): unknown {
    if (schema.const !== undefined) return schema.const;
    if (schema.default !== undefined) return schema.default;
    if (schema.properties) return instantiateObject(schema.properties);
    if (schema.prefixItems) return schema.prefixItems.map(extractValue);
    if (schema.type === 'string') return '[[PLACEHOLDER]]';
    if (schema.type === 'integer' || schema.type === 'number') return -1;
    if (schema.type === 'boolean') return false;
    if (schema.type === 'array') return [];
    if (schema.type === 'object') return {};
    return '[[PLACEHOLDER]]';
}

function resolveStandardNode(node: any, standardNodes: StandardNodeDef[]): void {
    const defId = node['definition-id'];
    if (!defId || typeof defId !== 'string') {
        // The older key names a definition too. The node keeps it, and gets the controls.
        const source = definitionLink(defId, node.metadata)?.name;
        const match = source ? findCataloguedStandard(standardNodes, source) : undefined;
        if (match) copyControls(node, match);
        return;
    }

    // If the pattern pins a version, let loadArchitecture → resolveDefinitionId handle it
    if (!isLocalDefinition(defId) && splitReference(defId).reference.includes('@')) return;

    const match = findStandardNode(defId, standardNodes);
    if (!match) return;

    copyControls(node, match);

    const isHubSourced = !!match.namespace;
    const hasCustomId = !!match.id && /[a-zA-Z]/.test(match.id);

    if (isHubSourced && hasCustomId && match.sha) {
        node['definition-id'] = hubReference(match.namespace!, match.id, match.sha, match.tags);
    } else if (!isHubSourced && isLocalDefinition(match.id)) {
        node['definition-id'] = match.id;
    } else {
        delete node['definition-id'];
        node.metadata = withMetadataKey(node.metadata, 'source-standard-node', match.id);
    }
}

function copyControls(node: any, match: StandardNodeDef): void {
    // Deep-copy controls; enrichment seeds the correct identity constants
    const stdControls = JSON.parse(JSON.stringify(match.controls ?? {}));

    const patternControls = node.controls;
    if (patternControls && typeof patternControls === 'object') {
        Object.assign(stdControls, patternControls);
    }
    node.controls = stdControls;
}

function findStandardNode(defId: string, standardNodes: StandardNodeDef[]): StandardNodeDef | undefined {
    if (isLocalDefinition(defId)) return standardNodes.find((n) => !n.namespace && n.id === defId);

    // CURIE: parse {namespace}:standards:{id} and match both namespace and id.
    const { reference, qualifiers } = splitReference(defId);
    const parts = reference.split(':');
    if (parts.length < 3 || parts[1] !== 'standards') return undefined;
    return findCataloguedStandard(
        standardNodes.filter((n) => n.namespace === parts[0]),
        parts[2],
        qualifiers
    );
}
