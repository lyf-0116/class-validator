import { ValidationMetadata } from './ValidationMetadata';
import { ConstraintMetadata } from './ConstraintMetadata';
import { ValidationSchema } from '../validation-schema/ValidationSchema';
import { ValidationSchemaToMetadataTransformer } from '../validation-schema/ValidationSchemaToMetadataTransformer';
import { getGlobal } from '../utils';
import { ValidationTypes } from '../validation/ValidationTypes';

/**
 * Storage all metadatas.
 */
export class MetadataStorage {
  // -------------------------------------------------------------------------
  // Private properties
  // -------------------------------------------------------------------------

  private validationMetadatas: Map<any, ValidationMetadata[]> = new Map();
  private constraintMetadatas: Map<any, ConstraintMetadata[]> = new Map();
  private targetMetadataCache: Map<Function, Map<string, ValidationMetadata[]>> = new Map();

  get hasValidationMetaData(): boolean {
    return !!this.validationMetadatas.size;
  }

  // -------------------------------------------------------------------------
  // Public Methods
  // -------------------------------------------------------------------------

  /**
   * Adds a new validation metadata.
   */
  addValidationSchema(schema: ValidationSchema): void {
    const validationMetadatas = new ValidationSchemaToMetadataTransformer().transform(schema);
    validationMetadatas.forEach(validationMetadata => this.addValidationMetadata(validationMetadata));
  }

  /**
   * Adds a new validation metadata.
   */
  addValidationMetadata(metadata: ValidationMetadata): void {
    this.targetMetadataCache.clear();

    const existingMetadata = this.validationMetadatas.get(metadata.target);

    if (existingMetadata) {
      existingMetadata.push(metadata);
    } else {
      this.validationMetadatas.set(metadata.target, [metadata]);
    }
  }

  /**
   * Adds a new constraint metadata.
   */
  addConstraintMetadata(metadata: ConstraintMetadata): void {
    const existingMetadata = this.constraintMetadatas.get(metadata.target);

    if (existingMetadata) {
      existingMetadata.push(metadata);
    } else {
      this.constraintMetadatas.set(metadata.target, [metadata]);
    }
  }

  /**
   * Groups metadata by their property names.
   */
  groupByPropertyName(metadata: ValidationMetadata[]): { [propertyName: string]: ValidationMetadata[] } {
    const grouped: { [propertyName: string]: ValidationMetadata[] } = {};
    metadata.forEach(metadata => {
      if (!grouped[metadata.propertyName]) grouped[metadata.propertyName] = [];
      grouped[metadata.propertyName].push(metadata);
    });
    return grouped;
  }

  /**
   * Gets all validation metadatas for the given object with the given groups.
   */
  getTargetValidationMetadatas(
    targetConstructor: Function,
    targetSchema: string,
    always: boolean,
    strictGroups: boolean,
    groups?: string[]
  ): ValidationMetadata[] {
    const cacheKey = this.getTargetMetadataCacheKey(targetSchema, always, strictGroups, groups);
    let targetCache = this.targetMetadataCache.get(targetConstructor);
    if (!targetCache) {
      targetCache = new Map();
      this.targetMetadataCache.set(targetConstructor, targetCache);
    }

    const cachedMetadatas = targetCache.get(cacheKey);
    if (cachedMetadatas) return cachedMetadatas;

    const includeMetadataBecauseOfAlwaysOption = (metadata: ValidationMetadata): boolean => {
      // `metadata.always` overrides global default.
      if (typeof metadata.always !== 'undefined') return metadata.always;

      // `metadata.groups` overrides global default.
      if (metadata.groups && metadata.groups.length) return false;

      // Use global default.
      return always;
    };

    const excludeMetadataBecauseOfStrictGroupsOption = (metadata: ValidationMetadata): boolean => {
      if (strictGroups) {
        // Validation is not using groups.
        if (!groups || !groups.length) {
          // `metadata.groups` has at least one group.
          if (metadata.groups && metadata.groups.length) return true;
        }
      }

      return false;
    };

    const hasGroups = !!groups && groups.length > 0;
    const includeMetadata = (metadata: ValidationMetadata): boolean => {
      if (includeMetadataBecauseOfAlwaysOption(metadata)) return true;
      if (excludeMetadataBecauseOfStrictGroupsOption(metadata)) return false;

      // An ungrouped condition is a global gate for the validations selected
      // by the current group. Grouped conditions keep their group semantics.
      if (metadata.type === ValidationTypes.CONDITIONAL_VALIDATION && !metadata.groups?.length) return true;

      if (hasGroups) {
        return !!metadata.groups?.length && !!metadata.groups.find(group => groups!.indexOf(group) !== -1);
      }

      return true;
    };

    const originalMetadatas = (this.validationMetadatas.get(targetConstructor) || []).filter(metadata => {
      if (metadata.target !== targetConstructor && metadata.target !== targetSchema) return false;
      return includeMetadata(metadata);
    });
    const originalValidationProperties = this.getValidationProperties(originalMetadatas);

    // Walk the actual prototype chain instead of every registered class. This
    // keeps validation independent from the total number of decorated classes.
    let inheritedConstructor = this.getParentConstructor(targetConstructor);
    const inheritedMetadatas: ValidationMetadata[] = [];
    const inheritedValidationProperties = new Set<string>();

    while (inheritedConstructor) {
      const metadatasForConstructor = this.validationMetadatas.get(inheritedConstructor) || [];
      const activeMetadatas = metadatasForConstructor.filter(metadata => {
        // Schemas do not support inheritance.
        if (typeof metadata.target === 'string') return false;
        if (metadata.target !== inheritedConstructor) return false;
        return includeMetadata(metadata);
      });

      activeMetadatas.forEach(metadata => {
        // A validation declared on a more derived class replaces every
        // validation for the same property when both are active in this call.
        if (originalValidationProperties.has(metadata.propertyName)) return;
        if (inheritedValidationProperties.has(metadata.propertyName)) return;
        inheritedMetadatas.push(metadata);
      });

      this.getValidationProperties(activeMetadatas).forEach(propertyName =>
        inheritedValidationProperties.add(propertyName)
      );
      inheritedConstructor = this.getParentConstructor(inheritedConstructor);
    }

    const metadatas = originalMetadatas.concat(inheritedMetadatas);

    // A conditional only has an effect when it gates a validation for the
    // property. Dropping conditional-only properties also preserves the
    // unknown-value and whitelist behaviour of validation groups.
    const propertiesWithValidations = this.getValidationProperties(metadatas);
    const result = metadatas.filter(metadata => propertiesWithValidations.has(metadata.propertyName));

    targetCache.set(cacheKey, result);
    return result;
  }

  private getTargetMetadataCacheKey(
    targetSchema: string,
    always: boolean,
    strictGroups: boolean,
    groups?: string[]
  ): string {
    const groupKey = groups === undefined ? 'u' : groups.length === 0 ? 'e' : groups.join('\u001f');
    return `${targetSchema || ''}\u001f${always ? 1 : 0}\u001f${strictGroups ? 1 : 0}\u001f${groupKey}`;
  }

  private getParentConstructor(targetConstructor: Function): Function | undefined {
    const prototype = targetConstructor.prototype;
    if (!prototype) return undefined;

    const parentPrototype = Object.getPrototypeOf(prototype);
    return parentPrototype ? parentPrototype.constructor : undefined;
  }

  private getValidationProperties(metadatas: ValidationMetadata[]): Set<string> {
    const properties = new Set<string>();
    metadatas.forEach(metadata => {
      if (metadata.type !== ValidationTypes.CONDITIONAL_VALIDATION) {
        properties.add(metadata.propertyName);
      }
    });
    return properties;
  }

  /**
   * Gets all validator constraints for the given object.
   */
  getTargetValidatorConstraints(target: Function): ConstraintMetadata[] {
    return this.constraintMetadatas.get(target) || [];
  }
}

/**
 * Gets metadata storage.
 * Metadata storage follows the best practices and stores metadata in a global variable.
 */
export function getMetadataStorage(): MetadataStorage {
  const global = getGlobal();

  if (!global.classValidatorMetadataStorage) {
    global.classValidatorMetadataStorage = new MetadataStorage();
  }

  return global.classValidatorMetadataStorage;
}
