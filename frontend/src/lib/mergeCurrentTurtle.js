import N3 from 'n3';
import toTurtle from '../model/toTurtle';
import { parseRDF } from './parse';
import { MEMBER_OF, NS } from './extract';

const { DataFactory, Writer, Store } = N3;
const { literal, namedNode, quad } = DataFactory;

const RDF_TYPE = namedNode( NS.rdf + 'type' );
const RDFS_LABEL = namedNode( NS.rdfs + 'label' );
const RDFS_COMMENT = namedNode( NS.rdfs + 'comment' );
const SKOS_PREF_LABEL = namedNode( NS.skos + 'prefLabel' );
const SKOS_ALT_LABEL = namedNode( NS.skos + 'altLabel' );
const SKOS_DEFINITION = namedNode( NS.skos + 'definition' );
const RDFS_DESCRIPTION = namedNode( NS.rdfs + 'description' );
const VARIABLE_CLASS = NS.iop + 'Variable';

const MANAGED_TYPE_IRIS = new Set([
  NS.iop + 'Variable',
  NS.iop + 'Entity',
  NS.iop + 'Property',
  NS.iop + 'StatisticalModifier',
  NS.iop + 'Constraint',
  NS.iop + 'System',
  NS.iop + 'SymmetricSystem',
  NS.iop + 'AsymmetricSystem',
]);

const MANAGED_PREDICATE_IRIS = new Set([
  NS.rdfs + 'label',
  NS.rdfs + 'comment',
  NS.iop + 'hasObjectOfInterest',
  NS.iop + 'hasProperty',
  NS.iop + 'hasMatrix',
  NS.iop + 'hasContextObject',
  NS.iop + 'hasStatisticalModifier',
  NS.iop + 'hasConstraint',
  NS.iop + 'hasPart',
  NS.iop + 'hasSource',
  NS.iop + 'hasTarget',
  NS.iop + 'hasNumerator',
  NS.iop + 'hasDenominator',
  NS.iop + 'constrains',
]);

function getFirstVariableTerm( store ) {
  const matches = store.getQuads( null, RDF_TYPE, namedNode( VARIABLE_CLASS ), null );
  return matches[0]?.subject ?? null;
}

function collectManagedSubjects( store, variableTerm ) {
  if( !variableTerm ) {
    return new Set();
  }

  const queue = [ variableTerm ];
  const visited = new Set();

  while( queue.length > 0 ) {
    const subject = queue.shift();
    const subjectKey = subject.value;

    if( visited.has( subjectKey ) ) {
      continue;
    }
    visited.add( subjectKey );

    // Follow only the structural predicates that the visualizer itself controls.
    for( const quad of store.getQuads( subject, null, null, null ) ) {
      if( !MANAGED_PREDICATE_IRIS.has( quad.predicate.value ) ) {
        continue;
      }
      if( quad.object.termType !== 'NamedNode' && quad.object.termType !== 'BlankNode' ) {
        continue;
      }
      queue.push( quad.object );
    }
  }

  return visited;
}

function isManagedQuad( quad, managedSubjects ) {
  if( !managedSubjects.has( quad.subject.value ) ) {
    return false;
  }

  if( quad.predicate.equals( RDF_TYPE ) ) {
    return MANAGED_TYPE_IRIS.has( quad.object.value );
  }

  return MANAGED_PREDICATE_IRIS.has( quad.predicate.value );
}

/** The links of the Variable to the variable sets it is a member of. */
function getSetLinks( store ) {
  const variableTerm = getFirstVariableTerm( store );
  return variableTerm
    ? store.getQuads( variableTerm, MEMBER_OF, null, null ).filter( ({ object }) => object.termType === 'NamedNode' )
    : [];
}

function serializeStore( store, prefixes ) {
  return new Promise( (resolve, reject) => {
    const writer = new Writer({ prefixes });
    writer.addQuads( store.getQuads( null, null, null, null ) );
    writer.end( (error, result) => {
      if( error ) {
        reject( error );
        return;
      }
      resolve( result );
    } );
  } );
}

/** The language of a label or description, '' for none, as the model keeps it: an IRI in its place has none either. */
const languageOf = (entry) => entry.object.language ?? '';

/**
 * Keep the labels and descriptions of the components that stay as the file has them, in all their languages.
 * Only the text that was edited is taken from the updated graph, in the language it was edited in.
 */
function keepUneditedTexts( store, updatedStore, subjects, edited ) {
  for( const iri of subjects ) {
    for( const [ field, predicate ] of [ [ 'label', RDFS_LABEL ], [ 'comment', RDFS_COMMENT ] ] ) {
      const texts = store.getQuads( iri, predicate, null, null );
      if( texts.length === 0 ) {
        continue;
      }
      const language = edited.comp?.getIri() === iri ? edited[ field ] : null;
      const unedited = (entry) => languageOf( entry ) !== language;
      updatedStore.removeQuads( updatedStore.getQuads( iri, predicate, null, null ).filter( unedited ) );
      updatedStore.addQuads( texts.filter( unedited ) );
    }
  }
}

/** Replace what a subject has under a predicate in one language ('' for none); an empty text only removes it. */
function replaceText( store, subject, predicate, language, text ) {
  store.removeQuads(
    store.getQuads( subject, predicate, null, null ).filter( (entry) => languageOf( entry ) === language )
  );
  if( text ) {
    store.addQuad( quad( subject, predicate, literal( text, language || undefined ) ) );
  }
}

/**
 * Write the edited model back into the Turtle it was read from
 * @param   {string}                                  currentTurtle
 * @param   {import('../model/models').Variable}      variable
 * @param   {import('./iadopt/editing').EditedTexts}  [edited]  the label or description that was edited, if any
 * @returns {Promise.<string>}
 */
export default async function mergeCurrentTurtle( currentTurtle, variable, edited = {} ) {
  const currentContent = currentTurtle?.trim();
  if( !currentContent ) {
    return toTurtle( variable );
  }

  try {
    const [ currentParsed, updatedParsed ] = await Promise.all([
      parseRDF( currentContent ),
      parseRDF( toTurtle( variable ) ),
    ]);

    const currentStore = new Store( currentParsed.store.getQuads( null, null, null, null ) );
    const updatedStore = updatedParsed.store;

    const currentManagedSubjects = collectManagedSubjects( currentStore, getFirstVariableTerm( currentStore ) );
    const updatedManagedSubjects = collectManagedSubjects( updatedStore, getFirstVariableTerm( updatedStore ) );

    // Blank nodes are new in every parse, so only components with an IRI are in both.
    keepUneditedTexts(
      currentParsed.store,
      updatedStore,
      [ ... updatedManagedSubjects ].filter( (subject) => currentManagedSubjects.has( subject ) ),
      edited
    );

    // The model has the Variable's sets too. A set is no component: what the file says about one stays.
    currentStore.removeQuads( getSetLinks( currentStore ) );
    currentStore.addQuads( getSetLinks( updatedStore ) );

    // Remove only the triples the visualizer is authoritative for, so backend-added metadata stays untouched.
    for( const quad of currentStore.getQuads( null, null, null, null ) ) {
      if( isManagedQuad( quad, currentManagedSubjects ) ) {
        currentStore.removeQuad( quad );
      }
    }

    // Reinsert the freshly edited visualizer triples on top of the preserved graph.
    for( const quad of updatedStore.getQuads( null, null, null, null ) ) {
      if( isManagedQuad( quad, updatedManagedSubjects ) ) {
        currentStore.addQuad( quad );
      }
    }

    if( edited.comp === variable ) {
      const variableTerm = getFirstVariableTerm( updatedStore );

      // A manual edit of the Variable label is an explicit user override. Keep all three public
      // label predicates aligned, while leaving formula-generated SKOS labels untouched for edits
      // to components, constraints, descriptions, or IRIs.
      if( edited.label != null ) {
        for( const predicate of [ SKOS_PREF_LABEL, SKOS_ALT_LABEL ] ) {
          replaceText( currentStore, variableTerm, predicate, edited.label, variable._label[ edited.label ] );
        }
      }

      // The Variable's description is published as both rdfs:comment and skos:definition, and the editor
      // has one field for the two. A manual edit of it replaces both, so neither keeps the old text.
      if( edited.comment != null ) {
        replaceText( currentStore, variableTerm, SKOS_DEFINITION, edited.comment, variable._comment[ edited.comment ] );
      }
    }

    // The edited component, where it is written with its IRI: a constraint never is.
    if( updatedManagedSubjects.has( edited.comp?.getIri() ) ) {
      const { comp, label, comment } = edited;
      const term = namedNode( comp.getIri() );

      // Another place that uses the same component may have written its old text instead.
      replaceText( currentStore, term, RDFS_LABEL, label, comp._label[ label ] );
      replaceText( currentStore, term, RDFS_COMMENT, comment, comp._comment[ comment ] );

      // The page reads these too, so an edited text also replaces the old one there. A link is no text, and stays.
      for( const [ predicate, language, texts ] of [
        [ SKOS_PREF_LABEL, label, comp._label ],
        [ SKOS_DEFINITION, comment, comp._comment ],
        [ RDFS_DESCRIPTION, comment, comp._comment ],
      ] ) {
        const old = currentStore.getQuads( term, predicate, null, null )
          .filter( ({ object }) => object.termType === 'Literal' && object.language === language );
        currentStore.removeQuads( old );
        if( old.length > 0 && texts[ language ] ) {
          currentStore.addQuad( quad( term, predicate, literal( texts[ language ], language || undefined ) ) );
        }
      }
    }

    return await serializeStore( currentStore, {
      ... currentParsed.prefixes,
      ... updatedParsed.prefixes,
    } );
  } catch (e) {
    console.error( e );
    // Fall back to the visualizer serialization instead of leaving the editor unusable.
    return toTurtle( variable );
  }
}
