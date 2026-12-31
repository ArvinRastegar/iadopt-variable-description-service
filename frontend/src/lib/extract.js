import { QueryEngine } from '@comunica/query-sparql-rdfjs';
import { Constraint, Entity, Property, VALID_SYSTEM_PROPERTIES, Variable } from '../model/models.js';
import { parseRDF } from './parse.js';

export const NS = {
  iop:  'https://w3id.org/iadopt/ont/',
  rdf:  'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  rdfs: 'http://www.w3.org/2000/01/rdf-schema#',
  skos: 'http://www.w3.org/2004/02/skos/core#',
};
/** the namespace of the Relation Ontology, which a file gets only for a Variable that is in a set */
export const OBO = 'http://purl.obolibrary.org/obo/';
/** "member of": a Variable names the variable sets it belongs to with it */
export const MEMBER_OF = OBO + 'RO_0002350';
const PROP_MAP = {
  label:      [ NS.rdfs + 'label', NS.skos + 'prefLabel' ],
  comment:    [ NS.rdfs + 'comment', NS.rdfs + 'description', NS.skos + 'definition' ],
  ooi:        [ NS.iop + 'hasObjectOfInterest' ],
  prop:       [ NS.iop + 'hasProperty' ],
  matrix:     [ NS.iop + 'hasMatrix' ],
  context:    [ NS.iop + 'hasContextObject' ],
  modifier:   [ NS.iop + 'hasStatisticalModifier' ],
  constraint: [ NS.iop + 'hasConstraint' ],
  systems:    [
    NS.iop + 'System',
    NS.iop + 'SymmetricSystem',
    NS.iop + 'AsymmetricSystem',
  ],
  sysComps:   VALID_SYSTEM_PROPERTIES.map( (p) => NS.iop + p ),
};

/**
 * Parse a RDF representation of the Variable to the internal object format
 * @param   {string}                      content  TTL representation of the Variable
 * @returns {Promise.<Array.<Variable>>}           list of parsed Variables in content
 */
export default async function extract( content ) {

  // parse into graph
  const {store: graph, prefixes } = await parseRDF( content );

  // this file's own prefixes shorten its IRIs too
  const namespaces = { ... prefixes, ... NS };

  // initialize engine
  const engine = new QueryEngine();

  // collect all Variables
  // variables might have multiple response rows
  /** @type {Object.<string, Variable>} */
  const result = {};
  /** @type {Object.<string, Concept>} */
  const entities = {};

  /* XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX Variable XXXXXXXXXXXXXXXXXXXXXXXXXXXXXX */

  let stream = await engine.queryBindings(`
    PREFIX iop: <${NS.iop}>

    SELECT DISTINCT
      ?variable
      ?label ?comment
    WHERE {
      ?variable a iop:Variable .
      OPTIONAL { ?variable  ${PROP_MAP.label.map( (el) => `<${el}>` ).join( '|' )}    ?label . }
      OPTIONAL { ?variable  ${PROP_MAP.comment.map( (el) => `<${el}>` ).join( '|' )}  ?comment . }
    }`, { sources: [graph] });
  for await (const binding of stream) {

    // build variable
    const variable = binding.get('variable')?.value;
    if( !variable ) {
      continue;
    }
    if( !(variable in result) ) {
      result[ variable ] = new Variable({
        iri:      variable,
        shortIri: getPrefixed( variable, namespaces ),
      });
      result[ variable ].prefixes = prefixes;
      result[ variable ].sets = graph.getObjects( variable, MEMBER_OF, null )
        .filter( (set) => set.termType === 'NamedNode' )
        .map( (set) => set.value );
    }
    /** @type {Variable} */
    const entry = result[ variable ];
    entities[ variable ] = entry;

    // add labels & descriptions
    let value = binding.get( 'label' );
    if( value ) {
      entry.setLabel( value.language, value.value );
    }
    value = binding.get( 'comment' );
    if( value ) {
      entry.setComment( value.language, value.value );
    }


    /* XXXXXXXXXXXXXXXXXXXXXXXXXXXX Components XXXXXXXXXXXXXXXXXXXXXXXXXXXXX */

    stream = await engine.queryBindings(`
      PREFIX iop: <${NS.iop}>

      SELECT DISTINCT
        ?prop ?value ?label ?comment
      WHERE {
        VALUES ?prop {
          iop:hasContextObject
          iop:hasMatrix
          iop:hasObjectOfInterest
          iop:hasProperty
          iop:hasStatisticalModifier
        }
        VALUES ?labelProp   { ${PROP_MAP.label.map( (el) => `<${el}>` ).join( ' ' )} }
        VALUES ?commentProp { ${PROP_MAP.comment.map( (el) => `<${el}>` ).join( ' ' )} }

        <${variable}> ?prop ?value .
        OPTIONAL{ ?value ?labelProp   ?label . }
        OPTIONAL{ ?value ?commentProp ?comment . }
      }
      ORDER BY DESC(?prop)`, { sources: [graph] });

    // add non-unique properties
    for await ( const binding of stream ) {

      const key = binding.get('prop')?.value;

      // entity
      const entity = binding.get( 'value' ).value;
      if( !(entity in entities) ) {

        // determine type of class
        const Type = key.includes('hasProperty') ? Property : Entity;

        // create entity object
        entities[ entity ] = new Type({
          iri:      entity,
          shortIri: getPrefixed( entity, namespaces ),
          isBlank:  binding.get( 'value' ).termType == 'BlankNode'
        });

        // attach it with the correct role
        switch( true ) {

          // Property
          case key.includes( 'hasProperty' ):
            entry.setProperty( entities[ entity ] );
            break;

          // Matrix
          case key.includes( 'hasMatrix' ):
            entry.setMatrix( entities[ entity ] );
            break;

          // ObjectOfInterest
          case key.includes( 'hasObjectOfInterest' ):
            entry.setObjectOfInterest( entities[ entity ] );
            break;

          // ContextObject
          case key.includes( 'hasContextObject' ):
            entry.addContextObject( entities[ entity ] );
            break;

          // StatisticalModifier
          case key.includes( 'hasStatisticalModifier' ):
            entry.setStatisticalModifier( entities[ entity ] );
            break;

        }
      }

      // label
      let value = binding.get( 'label' );
      if( value ) {
        entities[ entity ].setLabel( value.language, value.value );
      }
      // description
      value = binding.get( 'comment' );
      if( value ) {
        entities[ entity ].setComment( value.language, value.value );
      }

    }


    /* XXXXXXXXXXXXXXXXXXXXXXXXXXXXXX Systems XXXXXXXXXXXXXXXXXXXXXXXXXXXXXX */

    const varProps = [
      ... PROP_MAP.ooi, ... PROP_MAP.matrix, ... PROP_MAP.context,
      ... PROP_MAP.modifier, ... PROP_MAP.prop
    ];
    const sysStream = await engine.queryBindings(`
      PREFIX iop: <${NS.iop}>

      SELECT DISTINCT
        ?varProp ?system ?sysClass ?sysProp ?sysComp ?label ?comment
      WHERE {
        VALUES ?varProp  { ${varProps.map( (el) => `<${el}>` ).join( ' ' )} }
        VALUES ?sysClass { ${PROP_MAP.systems.map( (el) => `<${el}>` ).join( ' ' )} }
        VALUES ?sysProp  { ${PROP_MAP.sysComps.map( (el) => `<${el}>` ).join( ' ' )} }

        <${variable}> ?varProp ?system .
        ?system a        ?sysClass ;
                ?sysProp ?sysComp .

        OPTIONAL{ ?sysComp ${PROP_MAP.label.map( (el) => `<${el}>` ).join( '|' )}   ?label . }
        OPTIONAL{ ?sysComp ${PROP_MAP.comment.map( (el) => `<${el}>` ).join( '|' )} ?comment . }
      }
      ORDER BY ?sysComp
        `, { sources: [graph] });
    /** @type {Set<Entity>} */
    const systems = new Set(); // collect all systems for post-processing
    for await ( const binding of sysStream ) {
      // build an entity for the component
      const component = binding.get( 'sysComp' );
      const entity = new Entity({
        iri:      component?.value,
        shortIri: getPrefixed( component?.value, namespaces ),
        isBlank:  component.termType == 'BlankNode',
      });

      const parentIri = binding.get( 'system' )?.value;
      /** @type {Entity} */
      const parent = entities[ parentIri ];
      systems.add( parent );
      const siblings = Object
        .values( parent.getComponents() )
        .flatMap( (el) => el );
      const known = siblings.find( (sib) => sib.getId() == entity.getId() );

      // add labels & descriptions; a further row of a known component adds the languages it lacks
      const target = known ?? entity;
      let value = binding.get( 'label' );
      if( value && !(value.language in target._label) ) {
        target.setLabel( value.language, value.value );
      }
      value = binding.get( 'comment' );
      if( value && !(value.language in target._comment) ) {
        target.setComment( value.language, value.value );
      }

      // skip, if we already know this system component here
      if( known ) {
        continue;
      }

      // otherwise, register
      entities[ entity.getId() ] = entity;

      // link to parent component
      if( !parent ) {
        throw new Error( 'Could not extract parent of system component' );
      }
      parent.addComponent(
        binding.get( 'sysProp' )?.value.replace( NS.iop, '' ),
        entity
      );

    }

    // hacky workaround for SymmetricSystems that use the same entity twice
    // N3Store does (currently) not support duplicate triples which are used in these cases
    // so we make the assumption here that in symmetric systems with only one component,
    // this one component needs to be duplicated
    for( const system of systems ) {
      const componentMap = system.getComponents();
      if( ('hasPart' in componentMap) && (componentMap['hasPart'].length == 1) ) {
        system.addComponent( 'hasPart', componentMap['hasPart'][0].clone() );
      }
    }

    /* XXXXXXXXXXXXXXXXXXXXXXXXXXXX Constraints XXXXXXXXXXXXXXXXXXXXXXXXXXXX */

    const propStream = await engine.queryBindings(`
      PREFIX iop: <${NS.iop}>

      SELECT DISTINCT
        ?constraint ?label ?comment ?target
      WHERE {
        <${variable}> iop:hasConstraint ?constraint .

        OPTIONAL{ ?constraint ${PROP_MAP.label.map( (el) => `<${el}>` ).join( '|' )}   ?label . }
        OPTIONAL{ ?constraint ${PROP_MAP.comment.map( (el) => `<${el}>` ).join( '|' )} ?comment . }
        OPTIONAL{ ?constraint iop:constrains ?target . }
      }`, { sources: [graph] });

    // add non-unique properties
    for await ( const binding of propStream ) {

      // entity
      const entity = binding.get( 'constraint' ).value;
      if( !(entity in entities) ) {
        entities[ entity ] = new Constraint({
          iri:      entity,
          shortIri: getPrefixed( entity, namespaces ),
          isBlank:  binding.get( 'constraint' ).termType == 'BlankNode'
        });
        entry.addConstraint( entities[ entity ] );

      }

      // label
      let value = binding.get( 'label' );
      if( value ) {
        entities[ entity ].setLabel( value.language, value.value );
      }
      // description
      value = binding.get( 'comment' );
      if( value ) {
        entities[ entity ].setComment( value.language, value.value );
      }

      // get the target of the constraint
      const target = binding.get( 'target' )?.value;
      if( target ) {
        // some validation
        if( !(entity in entities) ) {
          throw new Error( 'Reference to undefined constraint!' );
        }
        if( !(target in entities) ) {
          throw new Error( 'Reference to undefined target of constraint!' );
        }
        entry.addConstraint( entities[ entity ], entities[ target ] );
      } else {
        throw new Error( 'No target given in constraint!' );
      }

    }

  }

  // done
  return Object.values( result );

}


/**
 * shorten a given IRI by trying to apply prefixes
 * @param   {string} iri          the IRI to shorten
 * @param   {Object.<string, string>} namespaces  the namespace of each prefix
 * @returns {string|null}         shortened IRI or null if no prefix was found
 */
export function getPrefixed( iri, namespaces ) {
  for( const [key, value] of Object.entries( namespaces ) ) {
    if( iri.startsWith( value ) ) {
      return iri.replace( value, `${key}:` );
    }
  }
}
