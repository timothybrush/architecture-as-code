type Schema = Record<string, unknown>;

const isSchema = (value: unknown): value is Schema => !!value && typeof value === 'object' && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The URL of a Standard on a CALM Hub. Other `$ref`s, such as those to the CALM schemas, are not node definitions. */
const STANDARD_URL = /^https?:\/\/[^?#]+\/calm\/namespaces\/[^/?#]+\/standards\/[^?#]+(\?[^#]*)?$/i;

/** A schema and each schema that its `allOf` adds to it. */
export function partsOf(schema: unknown): Schema[] {
    if (!isSchema(schema)) return [];
    return [schema, ...list(schema.allOf).flatMap(partsOf)];
}

/** Every leaf declaration a position offers, flattening nested `oneOf`/`anyOf`. */
export function alternativesOf(schema: any): any[] {
    const alternatives = schema?.oneOf?.length ? schema.oneOf : schema?.anyOf?.length ? schema.anyOf : null;
    return alternatives ? alternatives.flatMap(alternativesOf) : [schema];
}

/**
 * As `alternativesOf`, but each choice keeps what is written beside the `oneOf` or `anyOf` that offers
 * it: the declarations that apply, from the outermost to the choice itself.
 */
export function choicesOf(schema: any): unknown[][] {
    const alternatives = schema?.oneOf?.length ? schema.oneOf : schema?.anyOf?.length ? schema.anyOf : null;
    if (!alternatives) return [[schema]];
    const { oneOf: _oneOf, anyOf: _anyOf, ...beside } = schema;
    return alternatives.flatMap(choicesOf).map((layers: unknown[]) => [beside, ...layers]);
}

/** A longer `$ref` is not a URL of a Standard. The limit also bounds the time of the match. */
const MAX_REF_LENGTH = 2000;

/** The Standards that one declaration of a pattern names. */
export function standardRefs(schema: unknown): string[] {
    return partsOf(schema)
        .map((part) => part.$ref)
        .filter((ref): ref is string => typeof ref === 'string' && ref.length <= MAX_REF_LENGTH && STANDARD_URL.test(ref));
}

/** Each Standard that a node position of the pattern names, also in its alternatives. */
export function patternStandardRefs(pattern: unknown): string[] {
    const nodes = (pattern as { properties?: { nodes?: { prefixItems?: unknown } } } | undefined)?.properties?.nodes;
    return [...new Set(list(nodes?.prefixItems).flatMap(choicesOf).flatMap((layers) => standardRefs({ allOf: layers })))];
}
