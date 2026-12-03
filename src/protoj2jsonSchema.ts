import * as protobuf from 'protobufjs';
import type {AsyncAPISchema} from '@asyncapi/parser/esm/types';
import {googleProtoTypes} from './google-types';
import {Path} from './pathUtils';
import type {v3} from '@asyncapi/parser/esm/spec-types';
import {PrimitiveTypes} from './primitive-types';
import {AsyncAPISchemaDefinition} from '@asyncapi/parser/esm/spec-types/v3';
import {
  isOneOfRequired as protocGenValidateIsOneOfRequired,
  isRequired as protocGenValidateIsRequired,
  visit as protocGenValidateVisit
} from './protoc-gen-validate';
import {
  isOneOfRequired as protoValidateIsOneOfRequired,
  isRequired as protoValidateIsRequired,
  visit as protoValidateVisit
} from './protovalidate';

const ROOT_FILENAME = 'root';
const COMMENT_ROOT_NODE = '@RootNode';
const COMMENT_OPTION = '@Option';
const COMMENT_EXAMPLE = '@Example';
const COMMENT_DEFAULT = '@Default';

class Proto2JsonSchema {
  private root = new protobuf.Root();
  private protoParseOptions = {
    keepCase: true,
    alternateCommentMode: true
  };
  private mapperOptions: { [key: string]: string | boolean } = {
    primitiveTypesWithLimits: true
  };

  constructor(rawSchema: string) {
    this.parseOptionsAnnotation(rawSchema);

    this.process(ROOT_FILENAME, rawSchema);
  }

  private parseOptionsAnnotation(rawSchema: string) {
    const regex = /(\/\/|\*)\s*@Option\s+(?<key>\w{1,50})\s+(?<value>\S[^\r\n]{0,199})/g;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(rawSchema)) !== null) {
      // This is necessary to avoid infinite loops with zero-width matches
      if (m.index === regex.lastIndex) {
        regex.lastIndex++;
      }

      if (m.groups === undefined) {
        break;
      }

      if (m.groups.value === 'true') {
        this.mapperOptions[m.groups.key] = true;
      } else if (m.groups.value === 'false') {
        this.mapperOptions[m.groups.key] = false;
      } else {
        this.mapperOptions[m.groups.key] = m.groups.value;
      }
    }
  }

  private process(filename: string, source: string | ProtoAsJson) {
    if (!isString(source)) {
      const srcObject = source as ProtoAsJson;
      this.root.setOptions(srcObject.options);
      this.root.addJSON(srcObject.nested);
    } else {
      const srcStr = this.relaxProto3Required(source as string);
      (protobuf.parse as any).filename = filename;
      const parsed = protobuf.parse(srcStr, this.root, this.protoParseOptions);
      let i = 0;
      if (parsed.imports) {
        for (; i < parsed.imports.length; ++i) {
          this.fetch(parsed.imports[i], filename, false);
        }
      }

      if (parsed.weakImports) {
        for (i = 0; i < parsed.weakImports.length; ++i) {
          this.fetch(parsed.weakImports[i], filename, true);
        }
      }
    }
  }

  // protobufjs >= 8 rejects the proto2-only `required` field rule inside a
  // proto3 file (protobufjs 7 tolerated it). Preserve that leniency by dropping
  // a leading `required` rule so such fields parse as regular proto3 singular
  // fields. They are not required, so the author is warned to use `@Required`.
  // Anchored to the start of a line so it never touches option keys such as
  // `(buf.validate.field).required`, and matched up to the `=` of the field so
  // it never touches prose in a block comment.
  private relaxProto3Required(src: string): string {
    if (!(/^[ \t]*syntax[ \t]*=[ \t]*["']proto3["']/m).test(src)) {
      return src;
    }
    const fieldsWithIgnoredLabel: string[] = [];
    const labelledField = /^([ \t]*)required(\s+(?:map\s*<[^>]*>|[\w.]+)\s+)(\w+)(?=\s*=)/gm;
    const relaxedSrc = src.replace(labelledField, (_line, indent, type, fieldName) => {
      fieldsWithIgnoredLabel.push(fieldName);
      return `${indent}${type}${fieldName}`;
    });
    this.warnAboutIgnoredRequiredLabel(fieldsWithIgnoredLabel);
    return relaxedSrc;
  }

  private warnAboutIgnoredRequiredLabel(fieldNames: string[]) {
    if (fieldNames.length === 0) {
      return;
    }
    console.warn(`"required" is not a proto3 label and is ignored on: ${fieldNames.join(', ')}. ` +
      'Annotate these fields with @Required to mark them as required.');
  }

  // Bundled definition existence checking
  private getBundledFileName(filename: string): string | null {
    if (filename === 'validate/validate.proto' || filename === '/validate/validate.proto') {
      return 'validate/validate.proto';
    }
    if (filename === 'buf/validate/validate.proto' || filename === '/buf/validate/validate.proto') {
      return 'buf/validate/validate.proto';
    }

    let idx = filename.lastIndexOf('google/protobuf/');
    if (idx > -1) {
      const shortName = filename.substring(idx);
      if (shortName in protobuf.common) {
        return shortName;
      }
    }

    idx = filename.lastIndexOf('google/type/');
    if (idx > -1) {
      const shortName = filename.substring(idx);
      if (shortName in googleProtoTypes) {
        return shortName;
      }
    }

    return null;
  }

  private fetch(filename: string, parentFilename: string, weak: boolean) {
    const bundledFilename = this.getBundledFileName(filename) || filename;

    // Skip if already loaded / attempted
    if (this.root.files.indexOf(bundledFilename) > -1) {
      return;
    }
    this.root.files.push(bundledFilename);

    // Shortcut bundled definitions
    if (bundledFilename in protobuf.common) {
      // @ts-ignore
      this.process(bundledFilename, protobuf.common[bundledFilename] as ProtoAsJson);
      return;
    }

    if (bundledFilename in googleProtoTypes) {
      this.process(bundledFilename, googleProtoTypes[bundledFilename] as ProtoAsJson);
      return;
    }

    const resolvedFilename = Path.resolve(bundledFilename, parentFilename);

    if (!weak) {
      throw new Error(`Imports are currently not implemented. Can not load: ${resolvedFilename} defined in as ${filename} in ${parentFilename}`);
    }
  }

  public compile(): AsyncAPISchema {
    this.root.resolveAll();

    const rootItemCandidates = this.resolveByFilename(ROOT_FILENAME, this.root.nested as ProtoItems);
    const rootItem = this.findRootItem(rootItemCandidates);

    return this.compileMessage(rootItem, []);
  }

  private resolveByFilename(filename: string, items: ProtoItems) {
    const hits: protobuf.Type[] = [];
    for (const itemName in items) {
      const item = items[itemName] as any;
      if (item.filename === filename && item instanceof protobuf.Type) {
        hits.push(item);
      }

      if (item.nested) {
        hits.push(...this.resolveByFilename(filename, item.nested));
      }
    }

    return hits;
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private findRootItem(candidates: protobuf.Type[]): protobuf.Type {
    const usedTypes = new Map<string, Set<string>>();
    for (const candidate of candidates) {
      for (const fieldName in candidate.fields) {
        if (!usedTypes.has(candidate.fields[fieldName].type)) {
          usedTypes.set(
            candidate.fields[fieldName].type,
            new Set<string>([candidate.name])
          );
        } else {
          usedTypes.get(candidate.fields[fieldName].type)?.add(candidate.name);
        }
      }
    }

    const rootTypes: protobuf.Type[] = [];
    for (const candidate of candidates) {
      const isUsedBy = usedTypes.get(candidate.name);
      if (isUsedBy && (isUsedBy?.size > 1 || !isUsedBy.has(candidate.name))) {
        // This type was used in another type. And not only by itself.
        continue;
      }

      rootTypes.push(candidate);
    }

    if (rootTypes.length < 1) {
      throw new Error('Not found a root proto messages');
    }

    if (rootTypes.length === 1) {
      return rootTypes[0];
    }

    for (const rootType of rootTypes) {
      if (rootType.comment && rootType.comment.indexOf(COMMENT_ROOT_NODE) !== -1) {
        return rootType;
      }
    }

    const allRootTypes = rootTypes
      .map(rootType => rootType.name)
      .join(', ');

    throw new Error(`Found more than one root proto messages: ${allRootTypes}`);
  }

  private isRequired(field: protobuf.Field): boolean {
    return field.required ||
      this.hasRequiredAnnotation(field.comment) ||
      protocGenValidateIsRequired(field) ||
      protoValidateIsRequired(field);
  }

  private isOnlyMemberOfARequiredOneOf(field: protobuf.Field): boolean {
    return field.partOf !== null && this.isOneOfRequired(field.partOf);
  }

  private isOneOfRequired(oneOf: protobuf.OneOf): boolean {
    return this.hasRequiredAnnotation(oneOf.comment) ||
      protoValidateIsOneOfRequired(oneOf) ||
      protocGenValidateIsOneOfRequired(oneOf);
  }

  private hasRequiredAnnotation(comment: string | null): boolean {
    return comment !== null && (/@Required\b/i).test(comment);
  }

  /**
   * Compiles a protobuf message to JSON schema
   */
  // eslint-disable-next-line sonarjs/cognitive-complexity
  private compileMessage(item: protobuf.Type, stack: string[]): AsyncAPISchemaDefinition {
    const properties: { [key: string]: AsyncAPISchemaDefinition } = {};

    const obj: v3.AsyncAPISchemaDefinition = {
      title: item.name,
      type: 'object',
      required: [],
      properties,
    };

    const desc = this.extractDescription(item.comment);
    if (desc !== null && desc.length > 0) {
      obj.description = desc;
    }

    const timesSeenThisClassInStack = stack.filter(x => x === item.name).length;
    if (timesSeenThisClassInStack >= 2) {
      // Detected a recursion.
      delete obj.required;
      return obj;
    }

    stack.push(item.name);

    for (const fieldName in item.fields) {
      const field = item.fields[fieldName];

      if (field.partOf && field.partOf.oneof.length > 1) {
        // A oneof with 2+ members is compiled below. A one-member oneof, proto3 optional's synthetic one included,
        // is documented as its plain field.
        continue;
      }

      if (this.isRequired(field) || this.isOnlyMemberOfARequiredOneOf(field)) {
        obj.required?.push(fieldName);
      }

      if (field.repeated) {
        properties[field.name] = {
          type: 'array',
          items: this.compileField(field, item, stack.slice()),
        };

        const desc = this.extractDescription(field.comment);
        if (desc !== null && desc.length > 0) {
          properties[field.name].description = desc;
        }

        if (field.comment) {
          const minItemsPattern = /@MinItems\s(\d+)/i;
          const maxItemsPattern = /@MaxItems\s(\d+)/i;
          let m: RegExpExecArray | null;
          if ((m = minItemsPattern.exec(field.comment)) !== null) {
            properties[field.name].minItems = Number.parseInt(m[1], 10);
          }
          if ((m = maxItemsPattern.exec(field.comment)) !== null) {
            properties[field.name].maxItems = Number.parseInt(m[1], 10);
          }
        }

        protocGenValidateVisit(properties[field.name], field);
        protoValidateVisit(properties[field.name], field);
      } else {
        properties[field.name] = this.compileField(field, item, stack.slice());
      }
    }

    for (const oneOfItem of item.oneofsArray) {
      if (oneOfItem.fieldsArray.length < 2) {
        // Already compiled as a plain field above.
        continue;
      }

      if (!properties[oneOfItem.name]) {
        properties[oneOfItem.name] = {
          oneOf: []
        };
      }
      const oneOf = (properties[oneOfItem.name] as any)['oneOf'] as any[];

      if (this.isOneOfRequired(oneOfItem)) {
        obj.required?.push(oneOfItem.name);
      }

      for (const fieldName of oneOfItem.oneof) {
        const field = this.compileField(item.fields[fieldName], item, stack.slice());
        field['x-oneof-item'] = fieldName;

        oneOf.push(field);
      }
    }

    // @ts-ignore
    if (obj.required?.length < 1) {
      delete obj.required;
    }

    return obj;
  }

  /**
   * Compiles a protobuf enum to JSON schema
   */
  private compileEnum(field: protobuf.Enum): v3.AsyncAPISchemaDefinition {
    const enumMapping: { [key: string]: number } = {};
    for (const enumKey of Object.keys(field.values)) {
      enumMapping[enumKey] = field.values[enumKey];
    }

    const obj: v3.AsyncAPISchemaDefinition = {
      title: field.name,
      type: 'string',
      enum: Object.keys(field.values),
      'x-enum-mapping': enumMapping
    };

    this.addDefaultFromCommentAnnotations(obj, field.comment);

    return obj;
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private compileField(field: protobuf.Field, parentItem: protobuf.Type, stack: string[]): v3.AsyncAPISchemaDefinition {
    let obj: v3.AsyncAPISchemaDefinition = {};

    if (PrimitiveTypes.PRIMITIVE_TYPES_WITH_LIMITS[field.type.toLowerCase()]) {
      obj = (this.mapperOptions.primitiveTypesWithLimits) ?
        Object.assign(obj, PrimitiveTypes.PRIMITIVE_TYPES_WITH_LIMITS[field.type.toLowerCase()]) :
        Object.assign(obj, PrimitiveTypes.PRIMITIVE_TYPES_MINIMAL[field.type.toLowerCase()]);
      obj['x-primitive'] = field.type;
    } else {
      const item = parentItem.lookupTypeOrEnum(field.type);
      if (!item) {
        throw new Error(`Unable to resolve type "${field.type}" @ ${parentItem.fullName}`);
      }

      // noinspection SuspiciousTypeOfGuard
      if (item instanceof protobuf.Enum) {
        obj = Object.assign(obj, this.compileEnum(item));
      } else {
        obj = Object.assign(obj, this.compileMessage(item, stack));
      }

      if (field.type) {
        obj['x-type'] = field.type;
      }
    }

    this.addValidatorFromCommentAnnotations(obj, field.comment);
    this.addDefaultFromCommentAnnotations(obj, field.comment);
    if (!field.repeated) {
      protocGenValidateVisit(obj, field);
      protoValidateVisit(obj, field);
    }

    const desc = this.extractDescription(field.comment);
    if (desc !== null && desc.length > 0) {
      if (obj.description) {
        obj['x-type-description'] = obj.description;
      }
      obj.description = desc;
    }

    const examples = this.extractExamples(field.comment);
    if (examples !== null) {
      obj.examples = examples;
    }

    return obj;
  }

  private extractDescription(comment: string | null): string | null {
    if (!comment || comment?.length < 1) {
      return null;
    }

    comment = comment
      .replace(new RegExp(`\\s{0,15}${COMMENT_EXAMPLE}\\s{0,15}(.+)`, 'ig'), '')
      .replace(new RegExp(`\\s{0,15}${COMMENT_DEFAULT}\\s{0,15}(.+)`, 'ig'), '')
      .replace(new RegExp(`\\s{0,15}${COMMENT_OPTION}\\s{0,15}(.+)`, 'ig'), '')
      .replace(new RegExp(`\\s{0,15}${COMMENT_ROOT_NODE}`, 'ig'), '')
      .replace(/\s{0,15}@Required/ig, '')
      .replace(/\s{0,15}@Pattern\s{0,15}[^\r\n]{1,200}/ig, '')
      .replace(/\s{0,15}@(Min|Max|Minimum|Maximum|ExclusiveMinimum|ExclusiveMaximum|MultipleOf|MaxLength|MinLength|MaxItems|MinItems)\s{0,15}[\d.]{1,20}/ig, '')
      .trim();

    if (comment.length < 1) {
      return null;
    }

    return comment;
  }

  private extractExamples(comment: string | null): (string | ProtoAsJson)[] | null {
    if (!comment) {
      return null;
    }

    const examples: (string | ProtoAsJson)[] = [];

    let m: RegExpExecArray | null;
    const examplePattern = new RegExp(`\\s*${COMMENT_EXAMPLE}\\s(.+)$`, 'i');
    for (const line of comment.split('\n')) {
      if ((m = examplePattern.exec(line)) !== null) {
        // The result can be accessed through the `m`-variable.
        examples.push(tryParseToObject(m[1].trim()));
      }
    }

    if (examples.length < 1) {
      return null;
    }

    return examples;
  }

  /* eslint-disable security/detect-unsafe-regex */
  private addValidatorFromCommentAnnotations(obj: AsyncAPISchemaDefinition, comment: string | null) {
    if (comment === null || comment?.length < 1) {
      return;
    }

    const patternMin = /@Min\s([+-]?\d+(\.\d+)?)/i;
    const patternMax = /@Max\s([+-]?\d+(\.\d+)?)/i;
    const patternPattern = /@Pattern\s([^\n]+)/i;

    const patterns = new Map<string, RegExp>([
      ['minimum', /@Minimum\s([+-]?\d+(\.\d+)?)/i],
      ['maximum', /@Maximum\s([+-]?\d+(\.\d+)?)/i],
      ['exclusiveMinimum', /@ExclusiveMinimum\s([+-]?\d+(\.\d+)?)/i],
      ['exclusiveMaximum', /@ExclusiveMaximum\s([+-]?\d+(\.\d+)?)/i],
      ['multipleOf', /@MultipleOf\s(\d+(\.\d+)?)/i],
      ['maxLength', /@MaxLength\s(\d+)/i],
      ['minLength', /@MinLength\s(\d+)/i],
    ]);

    let m: RegExpExecArray | null;

    if ((m = patternMin.exec(comment)) !== null) {
      obj.minimum = parseFloat(m[1]);
    }

    if ((m = patternMax.exec(comment)) !== null) {
      obj.maximum = parseFloat(m[1]);
    }

    if ((m = patternPattern.exec(comment)) !== null) {
      obj.pattern = m[1].trim();
    }

    for (const e of patterns.entries()) {
      if ((m = e[1].exec(comment)) !== null) {
        obj[e[0]] = parseFloat(m[1]);
      }
    }
  }

  /* eslint-enable security/detect-unsafe-regex */

  private addDefaultFromCommentAnnotations(obj: AsyncAPISchemaDefinition, comment: string | null) {
    if (comment === null || comment?.length < 1) {
      return;
    }
    const defaultPattern = new RegExp(`\\s*${COMMENT_DEFAULT}\\s(.+)$`, 'i');
    let m: RegExpExecArray | null;

    if ((m = defaultPattern.exec(comment)) !== null) {
      obj.default = tryParseToObject(m[1]);
    }
  }
}

export function proto2jsonSchema(rawSchema: string): AsyncAPISchema {
  const compiler = new Proto2JsonSchema(rawSchema);
  return compiler.compile();
}

function isString(value: any): boolean {
  return typeof value === 'string' || value instanceof String;
}

function tryParseToObject(value: string): string | ProtoAsJson {
  if (value.charAt(0) === '{') {
    try {
      const json = JSON.parse(value);
      if (json) {
        return json;
      }
    } catch (_) {
      // Ignored error, seams not to be a valid json. Maybe just an example starting with an "{" but is not a json.
    }
  }

  return value;
}

type ProtoAsJson = { [k: string]: any };
type ProtoItems = { [k: string]: protobuf.ReflectionObject };
