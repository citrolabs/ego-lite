/**
 * The JSON Schema subset toolset manifests use for `inputSchema` and `outputSchema`.
 *
 * Toolsets describe their inputs and outputs so the runtime can reject bad
 * arguments before a toolset touches the site, and detect a site change when a
 * toolset returns data that no longer has the promised shape. A full JSON
 * Schema engine is not needed for that, and the SDK has no runtime
 * dependencies besides acorn, so this file implements only the keywords
 * below. Unknown keywords are ignored rather than rejected.
 */

export type JsonSchema = {
  type?: JsonType | JsonType[];
  description?: string;
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: string;
  anyOf?: JsonSchema[];
};

type JsonType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "object"
  | "array"
  | "null";

export type SchemaIssue = { path: string; message: string };

/**
 * Validate `value` and return every issue found. With `applyDefaults`, a
 * missing object property that has a `default` is filled in on a copy, and
 * the copy is returned as `value`.
 */
export function validateJsonSchema(
  schema: JsonSchema | undefined,
  value: unknown,
  { applyDefaults = false }: { applyDefaults?: boolean } = {},
): { value: unknown; issues: SchemaIssue[] } {
  const issues: SchemaIssue[] = [];
  if (!schema) return { value, issues };
  const result = visit(schema, value, "$", issues, applyDefaults);
  return { value: result, issues };
}

/** One-line description of the first issues, for error messages. */
export function formatSchemaIssues(issues: SchemaIssue[], limit = 3): string {
  const shown = issues
    .slice(0, limit)
    .map((issue) => `${issue.path}: ${issue.message}`);
  if (issues.length > limit) shown.push(`${issues.length - limit} more`);
  return shown.join("; ");
}

function visit(
  schema: JsonSchema,
  value: unknown,
  path: string,
  issues: SchemaIssue[],
  applyDefaults: boolean,
): unknown {
  if (schema.anyOf) {
    const { anyOf, ...siblings } = schema;
    // Defaults from sibling properties apply before the alternatives are
    // checked: { mode = "ok" } satisfies anyOf [{ required: ["mode"] }].
    const candidate = applyDefaults
      ? visit(siblings, value, path, [], true)
      : value;
    let matched: { result: unknown } | undefined;
    for (const option of anyOf) {
      const nested: SchemaIssue[] = [];
      const result = visit(option, candidate, path, nested, applyDefaults);
      if (nested.length === 0) {
        matched = { result };
        break;
      }
    }
    if (!matched) {
      // "url or id": alternatives that only require fields read better as a list.
      const alternatives = anyOf.every(
        (option) =>
          Array.isArray(option.required) && Object.keys(option).length === 1,
      )
        ? anyOf.map((option) => option.required!.join(" and "))
        : undefined;
      issues.push({
        path,
        message: alternatives
          ? `needs ${alternatives.join(" or ")}`
          : "does not match any allowed shape",
      });
      return value;
    }
    // Sibling keywords still apply, to the value with the branch's defaults.
    return visit(siblings, matched.result, path, issues, applyDefaults);
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(type, value))) {
      issues.push({
        path,
        message: `expected ${types.join(" or ")}, got ${describe(value)}`,
      });
      return value;
    }
  }
  if (schema.const !== undefined && !sameJson(schema.const, value)) {
    issues.push({ path, message: `must be ${JSON.stringify(schema.const)}` });
  }
  if (schema.enum && !schema.enum.some((option) => sameJson(option, value))) {
    issues.push({
      path,
      message: `must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`,
    });
  }
  if (typeof value === "string") {
    // JSON Schema counts characters (code points), not UTF-16 units.
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) {
      issues.push({
        path,
        message: `must be at least ${schema.minLength} characters`,
      });
    }
    if (schema.maxLength !== undefined && length > schema.maxLength) {
      issues.push({
        path,
        message: `must be at most ${schema.maxLength} characters`,
      });
    }
    if (
      schema.pattern !== undefined &&
      !new RegExp(schema.pattern).test(value)
    ) {
      issues.push({ path, message: `must match /${schema.pattern}/` });
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      issues.push({ path, message: `must be >= ${schema.minimum}` });
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      issues.push({ path, message: `must be <= ${schema.maximum}` });
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      issues.push({
        path,
        message: `must have at least ${schema.minItems} items`,
      });
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      issues.push({
        path,
        message: `must have at most ${schema.maxItems} items`,
      });
    }
    if (schema.items) {
      const items = schema.items;
      return value.map((item, index) =>
        visit(items, item, `${path}[${index}]`, issues, applyDefaults),
      );
    }
    return value;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = applyDefaults ? { ...value } : value;
    const properties = schema.properties || {};
    // Only own properties count: an inherited `constructor` is not a field.
    const own = (name: string) =>
      Object.hasOwn(value, name) ? value[name] : undefined;
    for (const name of schema.required || []) {
      if (
        own(name) === undefined &&
        !(applyDefaults && properties[name]?.default !== undefined)
      ) {
        issues.push({ path: `${path}.${name}`, message: "is required" });
      }
    }
    for (const [name, propertySchema] of Object.entries(properties)) {
      const propertyPath = `${path}.${name}`;
      if (own(name) === undefined) {
        if (applyDefaults && propertySchema.default !== undefined) {
          // A default is an argument too: it must satisfy its own schema.
          out[name] = visit(
            propertySchema,
            structuredClone(propertySchema.default),
            `${propertyPath} (default)`,
            issues,
            applyDefaults,
          );
        }
        continue;
      }
      const checked = visit(
        propertySchema,
        value[name],
        propertyPath,
        issues,
        applyDefaults,
      );
      // Without defaults validation is read-only: results may be frozen.
      if (applyDefaults) out[name] = checked;
    }
    if (schema.additionalProperties !== undefined) {
      for (const name of Object.keys(value)) {
        if (Object.hasOwn(properties, name)) continue;
        if (schema.additionalProperties === false) {
          const known = Object.keys(properties);
          issues.push({
            path: `${path}.${name}`,
            message: known.length
              ? `is not allowed (expected ${known.join(", ")})`
              : "is not allowed",
          });
        } else if (typeof schema.additionalProperties === "object") {
          const checked = visit(
            schema.additionalProperties,
            value[name],
            `${path}.${name}`,
            issues,
            applyDefaults,
          );
          if (applyDefaults) out[name] = checked;
        }
      }
    }
    return out;
  }
  return value;
}

function matchesType(type: JsonType, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (value === undefined) return "nothing";
  return typeof value;
}

/** JSON equality: object key order does not matter, array order does. */
function sameJson(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => sameJson(item, right[index]))
    );
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const keys = Object.keys(left);
    return (
      keys.length === Object.keys(right).length &&
      keys.every(
        (key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]),
      )
    );
  }
  return Object.is(left, right) || left === right;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

/**
 * Compact call shape: `{ user?, limit? }`. Required properties have
 * no question mark. Only top-level properties are shown.
 */
export function schemaCallShape(schema: JsonSchema | undefined): string {
  const properties = Object.keys(schema?.properties || {});
  if (properties.length === 0) return "{}";
  const required = new Set(schema?.required || []);
  return `{ ${properties
    .map((name) => (required.has(name) ? name : `${name}?`))
    .join(", ")} }`;
}

/**
 * An executable call: required arguments with placeholder values, e.g.
 * `await page.webmcp.callTool("wikipedia_search", { query: "<query>" })`.
 * Optional arguments are listed separately by schemaOptionalArgs().
 */
export function schemaCallExample(
  name: string,
  schema: JsonSchema | undefined,
): string {
  const properties = schema?.properties || {};
  const required = requiredForExample(schema).filter((name) =>
    Object.hasOwn(properties, name),
  );
  const head = `await page.webmcp.callTool(${JSON.stringify(name)}`;
  if (required.length === 0) return `${head})`;
  const fields = required.map(
    (name) =>
      `${/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name)}: ${placeholder(name, properties[name])}`,
  );
  return `${head}, { ${fields.join(", ")} })`;
}

/**
 * Required arguments for an example call: `required`, plus the first
 * alternative of an `anyOf` of requirements (e.g. "url or id" → url).
 */
function requiredForExample(schema: JsonSchema | undefined): string[] {
  const alternative = schema?.anyOf?.find(
    (option) => Array.isArray(option.required) && option.required.length > 0,
  );
  return [...(schema?.required || []), ...(alternative?.required || [])];
}

/** "limit = 20, lang" style list of optional arguments, or "". */
export function schemaOptionalArgs(schema: JsonSchema | undefined): string {
  const required = new Set(requiredForExample(schema));
  return Object.entries(schema?.properties || {})
    .filter(([name]) => !required.has(name))
    .map(([name, property]) =>
      property.default === undefined
        ? name
        : `${name} = ${JSON.stringify(property.default)}`,
    )
    .join(", ");
}

function placeholder(name: string, schema: JsonSchema): string {
  if (schema.default !== undefined) return JSON.stringify(schema.default);
  if (schema.enum?.length) return JSON.stringify(schema.enum[0]);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case "integer":
    case "number":
      return String(schema.minimum ?? 1);
    case "boolean":
      return "true";
    case "array":
      return "[]";
    case "object":
      return "{}";
    default:
      return JSON.stringify(`<${name}>`);
  }
}

/**
 * Compact result shape for hints, with every nested field:
 * `{ user, posts[]: { id, author: { name, handle } } }`. Listing the fields
 * of the items lets an Agent pick what it needs in its first call instead of
 * printing the whole result to look at it. Schemas have no `$ref`, so the
 * recursion ends.
 */
export function schemaResultShape(schema: JsonSchema | undefined): string {
  if (!schema) return "any";
  const shape = objectOrArray(schema);
  if (shape?.type === "array") {
    const inner = shape.schema.items
      ? schemaResultShape(shape.schema.items)
      : "any";
    return `${inner}[]`;
  }
  if (shape?.type === "object") return fieldsShape(shape.schema);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  return type || "any";
}

function fieldsShape(schema: JsonSchema): string {
  return `{ ${Object.entries(schema.properties || {})
    .map(([name, property]) => {
      const shape = objectOrArray(property);
      if (shape?.type === "array") {
        const items = shape.schema.items && objectOrArray(shape.schema.items);
        return items?.type === "object"
          ? `${name}[]: ${fieldsShape(items.schema)}`
          : `${name}[]`;
      }
      if (shape?.type === "object")
        return `${name}: ${fieldsShape(shape.schema)}`;
      return name;
    })
    .join(", ")} }`;
}

/**
 * The object or array a schema describes, looking through a nullable type
 * (`["object", "null"]`) or an `anyOf` branch.
 */
function objectOrArray(
  schema: JsonSchema,
): { type: "object" | "array"; schema: JsonSchema } | undefined {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes("array")) return { type: "array", schema };
  if (types.includes("object") && schema.properties)
    return { type: "object", schema };
  for (const branch of schema.anyOf || []) {
    const found = objectOrArray(branch);
    if (found) return found;
  }
  return undefined;
}
