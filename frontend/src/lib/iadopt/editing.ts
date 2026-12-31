import {
  Constraint,
  Entity,
  shownLanguage,
  Variable,
  VALID_ASYMMETRIC_SYSTEM_PROPERTY_PAIRS,
  VALID_SYMMETRIC_SYSTEM_PROPERTIES,
  type Concept,
} from '@/model/models.js';

/*
 * Model edits behind the inspector. They follow the previous diagram editor (src/lib/addEditor.js
 * in the old frontend) step by step, so the Turtle they produce is the same.
 */

export type Shape = 'simple' | 'asym' | 'sym';
export type AddableToVariable = 'ContextObject' | 'Matrix' | 'StatisticalModifier';

export interface Fields {
  label: string;
  iri: string;
  comment: string;
  /** For the variable: the IRIs of the variable sets it is a member of. */
  sets?: string[];
}

export interface ShapeChoice {
  shape: Shape;
  /** Index into VALID_ASYMMETRIC_SYSTEM_PROPERTY_PAIRS, used when shape is 'asym'. */
  pairIndex: number;
}

export const ASYMMETRIC_PAIRS: string[][] = VALID_ASYMMETRIC_SYSTEM_PROPERTY_PAIRS;

export function fieldsOf(comp: Concept): Fields {
  return {
    label: comp.getLabel() ?? '',
    iri: comp.getIri() ?? '',
    comment: comp.getComment() ?? '',
    ...(comp instanceof Variable ? { sets: comp.sets } : {}),
  };
}

export function shapeOf(comp: Concept): ShapeChoice {
  if (!(comp instanceof Entity) || !comp.isSystem()) return { shape: 'simple', pairIndex: 0 };
  if (comp.isSymmetricSystem()) return { shape: 'sym', pairIndex: 0 };
  const first = comp.getComponentKeys()[0];
  const pairIndex = Math.max(0, ASYMMETRIC_PAIRS.findIndex((pair) => pair.includes(first)));
  return { shape: 'asym', pairIndex };
}

/** Entities that can become systems: matrix, context object and object of interest, as before. */
export function canChangeShape(comp: Concept): boolean {
  return comp instanceof Entity && ['OoI', 'Matrix', 'ContextObject'].includes(comp.getRole());
}

/** The model constructors take plain strings too, although their JSDoc only names language maps. */
type Init = { label?: string; iri?: string; comment?: string };
const init = (value: Init) => value as unknown as ConstructorParameters<typeof Entity>[0];

function placeholderParts(): [Entity, Entity] {
  return [new Entity(init({ label: 'Component 1' })), new Entity(init({ label: 'Component 2' }))];
}

function applyShape(entity: Entity, choice: ShapeChoice) {
  switch (choice.shape) {
    case 'simple':
      // Clear out any system components and their constraints.
      entity.removeComponents();
      break;
    case 'asym': {
      const props = ASYMMETRIC_PAIRS[choice.pairIndex] ?? ASYMMETRIC_PAIRS[0];
      if (entity.isSystem()) {
        const before = entity.getComponentKeys();
        if (!props.includes(before[0])) {
          // changeComponentKeys needs one property per existing part, and a pair has two.
          if (entity.getComponentCount() !== 2) {
            throw new Error('A source and target needs exactly two parts. Make it a single entity first, then choose source and target.');
          }
          entity.changeComponentKeys(props);
        }
      } else {
        const [a, b] = placeholderParts();
        entity.addComponent(props[0], a);
        entity.addComponent(props[1], b);
      }
      break;
    }
    case 'sym': {
      const part = VALID_SYMMETRIC_SYSTEM_PROPERTIES[0];
      if (entity.isSystem()) {
        if (!entity.isSymmetricSystem()) {
          entity.changeComponentKeys(Array(entity.getComponentCount()).fill(part));
        }
      } else {
        const [a, b] = placeholderParts();
        entity.addComponent(part, a);
        entity.addComponent(part, b);
      }
      break;
    }
  }
}

/** What a save changed in a component's texts, for mergeCurrentTurtle: each language is '' for none, null when that text stayed. */
export interface EditedTexts {
  comp: Concept;
  label: string | null;
  comment: string | null;
}

/** Save label, IRI, description and, for entities, the shape, for the variable its sets. Returns which of the two texts changed, and in which language. */
export function applyEdit(comp: Concept, fields: Fields, choice?: ShapeChoice): EditedTexts {
  const label = shownLanguage(comp._label) ?? '';
  const comment = shownLanguage(comp._comment) ?? '';
  const edited = {
    comp,
    label: (comp.getLabel() ?? '') !== fields.label ? label : null,
    comment: (comp.getComment() ?? '') !== fields.comment ? comment : null,
  };

  comp.setLabel(label, fields.label);
  comp.setIri(fields.iri.trim() || null);
  comp.setComment(comment, fields.comment);
  if (comp instanceof Variable && fields.sets) comp.sets = fields.sets;

  if (choice && comp instanceof Entity && canChangeShape(comp)) applyShape(comp, choice);
  return edited;
}

/** What can still be added to the variable: there is at most one matrix and one statistical modifier. */
export function addableToVariable(variable: Variable): AddableToVariable[] {
  const options: AddableToVariable[] = ['ContextObject'];
  if (!variable.getMatrix()) options.push('Matrix');
  if (!variable.getStatisticalModifier()) options.push('StatisticalModifier');
  return options;
}

export function addToVariable(variable: Variable, type: AddableToVariable, fields: Fields, choice?: ShapeChoice): Entity {
  const entity = new Entity(init({
    label: fields.label || undefined,
    iri: fields.iri.trim() || undefined,
    comment: fields.comment || undefined,
  }));
  if (choice && type !== 'StatisticalModifier' && choice.shape !== 'simple') applyShape(entity, choice);

  if (type === 'ContextObject') variable.addContextObject(entity);
  else if (type === 'Matrix') variable.setMatrix(entity);
  else variable.setStatisticalModifier(entity);
  return entity;
}

/** Every component except a constraint can be narrowed by a new constraint. */
export function canAddConstraint(comp: Concept): boolean {
  return !(comp instanceof Constraint) && !(comp instanceof Variable);
}

export function addConstraint(target: Concept, fields: Fields): Constraint {
  const constraint = new Constraint(init({
    label: fields.label || undefined,
    comment: fields.comment || undefined,
  }));
  target.getVariable().addConstraint(constraint, target as Entity);
  return constraint;
}

/** The variable, its property and object of interest, and system parts cannot be deleted. */
export function canDelete(comp: Concept): boolean {
  return !['Variable', 'OoI', 'Property', 'SystemComponent'].includes(comp.getRole());
}

export function deleteComponent(comp: Concept): void {
  if (comp instanceof Constraint || comp instanceof Entity) comp.remove();
}
