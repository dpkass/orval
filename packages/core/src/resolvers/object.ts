import { getEnum, getEnumMembers } from '../getters/enum';
import type { FormDataContext } from '../getters/object';
import { isComponentRef } from '../getters/ref';
import type {
  ContextSpec,
  OpenApiReferenceObject,
  OpenApiSchemaObject,
  ResolverValue,
  ScalarValue,
} from '../types';
import {
  dedupeUnionType,
  isReference,
  isSchemaNullable,
  jsDoc,
} from '../utils';
import { resolveValue } from './value';

interface ResolveOptions {
  schema: OpenApiSchemaObject | OpenApiReferenceObject;
  propName?: string;
  combined?: boolean;
  context: ContextSpec;
  formDataContext?: FormDataContext;
}

interface CreateTypeAliasOptions {
  resolvedValue: ResolverValue;
  propName: string | undefined;
  context: ContextSpec;
}

const nullableRefAnnotationKeys = new Set([
  'anyOf',
  'oneOf',
  'description',
  'title',
  'deprecated',
  'readOnly',
  'writeOnly',
  'default',
  'example',
  'examples',
  'externalDocs',
  'xml',
]);

function getNullableComponentRef(
  schema: OpenApiSchemaObject | OpenApiReferenceObject,
): OpenApiReferenceObject | undefined {
  if (isReference(schema) || schema.allOf || (schema.anyOf && schema.oneOf)) {
    return undefined;
  }

  const members = (schema.anyOf ?? schema.oneOf) as
    | (OpenApiSchemaObject | OpenApiReferenceObject)[]
    | undefined;
  if (
    members?.length !== 2 ||
    Object.keys(schema).some((key) => !nullableRefAnnotationKeys.has(key))
  ) {
    return undefined;
  }

  const refMember = members.find(
    (member): member is OpenApiReferenceObject =>
      isReference(member) &&
      isComponentRef(member.$ref) &&
      Object.keys(member).length === 1,
  );
  const nullMember = members.find(
    (member) =>
      !isReference(member) &&
      member.type === 'null' &&
      Object.keys(member).length === 1,
  );

  return refMember && nullMember ? refMember : undefined;
}

/**
 * Wraps inline object type in a type alias.
 * E.g. `{ foo: string }` → value becomes `FooBody`, schema gets `export type FooBody = { foo: string };`
 */
export function createTypeAliasIfNeeded({
  resolvedValue,
  propName,
  context,
}: CreateTypeAliasOptions): ScalarValue | undefined {
  if (!propName) {
    return undefined;
  }

  if (resolvedValue.isEnum || resolvedValue.type !== 'object') {
    return undefined;
  }

  // aliasCombinedTypes (v7 compat): match '|' and '&' so 'string | number' creates named type
  // v8 default: only match '{' so combined primitives are inlined
  const aliasPattern = context.output.override.aliasCombinedTypes
    ? String.raw`{|&|\|`
    : '{';
  if (!new RegExp(aliasPattern).test(resolvedValue.value)) {
    return undefined;
  }

  const { originalSchema } = resolvedValue;
  const doc = jsDoc(originalSchema);
  const isConstant = 'const' in originalSchema;
  const constantIsString =
    'type' in originalSchema &&
    (originalSchema.type === 'string' ||
      (Array.isArray(originalSchema.type) &&
        originalSchema.type.includes('string')));

  const model = isConstant
    ? `${doc}export const ${propName} = ${constantIsString ? `'${originalSchema.const}'` : originalSchema.const} as const;\n`
    : `${doc}export type ${propName} = ${resolvedValue.value};\n`;

  return {
    value: propName,
    imports: [{ name: propName, isConstant }],
    schemas: [
      ...resolvedValue.schemas,
      {
        name: propName,
        model,
        imports: resolvedValue.imports,
        dependencies: resolvedValue.dependencies,
        kind: 'schema',
      },
    ],
    isEnum: false,
    type: 'object',
    isRef: resolvedValue.isRef,
    hasReadonlyProps: resolvedValue.hasReadonlyProps,
    dependencies: resolvedValue.dependencies,
  };
}

function resolveObjectOriginal({
  schema,
  propName,
  combined = false,
  context,
  formDataContext,
}: ResolveOptions): ResolverValue {
  const nullableRef = getNullableComponentRef(schema);
  if (nullableRef) {
    const resolvedRef = resolveValue({
      schema: nullableRef,
      name: propName,
      context,
      formDataContext,
    });
    return {
      ...resolvedRef,
      value: dedupeUnionType(`${resolvedRef.value} | null`),
      // The union is still an inline composition. Keeping it non-ref lets the
      // enclosing schema remove recursive self-imports while retaining the
      // component import for ordinary properties.
      isRef: false,
      originalSchema: schema as OpenApiSchemaObject,
    };
  }

  const resolvedValue = resolveValue({
    schema,
    name: propName,
    context,
    formDataContext,
  });

  // Try to create a type alias for object types
  const aliased = createTypeAliasIfNeeded({
    resolvedValue,
    propName,
    context,
  });
  if (aliased) {
    return {
      ...aliased,
      originalSchema: resolvedValue.originalSchema,
    };
  }

  if (propName && resolvedValue.isEnum && !combined && !resolvedValue.isRef) {
    const doc = jsDoc(resolvedValue.originalSchema);
    const enumValue = getEnum(
      getEnumMembers(resolvedValue.originalSchema),
      propName,
      isSchemaNullable(resolvedValue.originalSchema),
      context.output.override.enumGenerationType,
      context.output.override.namingConvention.enum,
    );

    return {
      value: propName,
      imports: [{ name: propName }],
      schemas: [
        ...resolvedValue.schemas,
        {
          name: propName,
          model: doc + enumValue,
          imports: resolvedValue.imports,
          dependencies: resolvedValue.dependencies,
          kind: 'enum',
        },
      ],
      isEnum: false,
      type: 'enum',
      originalSchema: resolvedValue.originalSchema,
      isRef: resolvedValue.isRef,
      hasReadonlyProps: resolvedValue.hasReadonlyProps,
      dependencies: [...resolvedValue.dependencies, propName],
    };
  }

  return resolvedValue;
}

const resolveObjectCacheMap = new Map<string, ResolverValue>();

export function resolveObject({
  schema,
  propName,
  combined = false,
  context,
  formDataContext,
}: ResolveOptions): ResolverValue {
  const hashKey = JSON.stringify({
    schema,
    propName,
    combined,
    projectName: context.projectName ?? context.output.target,
    formDataContext,
    dynamicScope: context.dynamicScope,
  });

  if (resolveObjectCacheMap.has(hashKey)) {
    // .has(...) guarantees existence
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    return resolveObjectCacheMap.get(hashKey)!;
  }

  const result = resolveObjectOriginal({
    schema,
    propName,
    combined,
    context,
    formDataContext,
  });

  resolveObjectCacheMap.set(hashKey, result);

  return result;
}
