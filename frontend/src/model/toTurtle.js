import { NS, OBO } from '../lib/extract';
import { Concept, Constraint } from './models';

// paddings for turtle output
const PADDING = '    ';

// collect blank nodes identifiers
/** @type {Map<Concept, string>} */
const blankNodes = new Map();

// the prefixes the current Variable is written with
/** @type {Object.<string, string>} */
let namespaces = NS;

/**
 * a Turtle string literal; quotes, backslashes and line breaks in the value are escaped
 * @param   {string}  value
 * @returns {string}
 */
function literal( value ) {
  return `"${String( value ).replace( /\\/g, '\\\\' ).replace( /"/g, '\\"' ).replace( /\n/g, '\\n' ).replace( /\r/g, '\\r' )}"`;
}

/**
 * a long Turtle string literal, which keeps line breaks; quotes and backslashes are escaped
 * @param   {string}  value
 * @returns {string}
 */
function longLiteral( value ) {
  return `"""${String( value ).replace( /\\/g, '\\\\' ).replace( /"/g, '\\"' )}"""`;
}

/**
 * the literals of a text in every language it has, each with its language tag
 * @param   {Object.<string, string>}   texts   the text for each language, '' for none
 * @param   {function(string): string}  quote   literal or longLiteral
 * @returns {Array.<string>}
 */
function literals( texts, quote ) {
  return Object.entries( texts )
    .filter( ([ _, text ]) => text )
    .map( ([ language, text ]) => quote( text ) + (language && `@${language}`) );
}

/**
 * convert a given Variable into its Turtle representation
 *
 * @param   {import('./models').Variable}   variable      variable to serialize
 * @returns {string}
 */
export default function toTurtle( variable ) {

  // the prefixes of its own file, but the names written below keep our meaning
  namespaces = { ... variable.prefixes, ... NS };
  if( variable.sets.length > 0 ) {
    namespaces.obo = OBO;
  }

  // collect result; start with namespaces
  const result = Object.entries( namespaces )
    .map( ([ prefix, iri]) => `@prefix ${prefix}: <${iri }> .`);

  // collect triples
  const triples = {};
  /** @type {string} */
  let iri, klass;
  /** @type {Concept} */
  let concept;

  // variable
  const varIri = getId( variable );
  triples[ varIri ] = {
    'a': [ 'iop:Variable', ],
  };
  addCommonProperties( triples[varIri], variable );
  concept = variable.getObjectOfInterest();
  if( concept ) {
    triples[ varIri ][ 'iop:hasObjectOfInterest' ] = [ getId( concept ) ];
  }
  concept = variable.getMatrix();
  if( concept ) {
    triples[ varIri ][ 'iop:hasMatrix' ] = [ getId( concept ) ];
  }
  if( variable.getContextObjects().length > 0 ) {
    triples[ varIri ][ 'iop:hasContextObject' ] = variable.getContextObjects().map( (c) => getId( c ) );
  }
  concept = variable.getStatisticalModifier();
  if( concept ) {
    triples[ varIri ][ 'iop:hasStatisticalModifier' ] = [ getId( concept ) ];
  }
  concept = variable.getProperty();
  if( concept ) {
    triples[ varIri ][ 'iop:hasProperty' ] = [ getId( concept ) ];
  }
  if( variable.getConstraints().length > 0 ) {
    triples[ varIri ][ 'iop:hasConstraint' ] = variable.getConstraints()
      .map( serializeConstraint );
  }
  if( variable.sets.length > 0 ) {
    triples[ varIri ][ 'obo:RO_0002350' ] = variable.sets.map( (set) => `<${set}>` );
  }


  // components
  const components = [
    variable.getObjectOfInterest(),
    variable.getMatrix(),
    variable.getStatisticalModifier(),
    variable.getProperty(),
    ... (variable.getContextObjects() ?? [])
  ].filter( (c) => c );
  for( const concept of components ) {

    // basic properties
    iri = getId( concept );
    switch( concept.getRole() ) {
      case 'Property':
        klass = 'iop:Property';
        break;
      case 'StatisticalModifier':
        klass = 'iop:StatisticalModifier';
        break;
      default:
        klass = 'iop:Entity';
    }
    triples[ iri ] = {
      'a': [ klass ]
    };
    addCommonProperties( triples[ iri ], concept );

    // add system components
    if( concept.isSystem() ) {

      triples[ iri ][ 'a' ].push(
        concept.isSymmetricSystem()
          ? 'iop:SymmetricSystem'
          : 'iop:AsymmetricSystem'
      );

      const sysComponents = concept.getComponents();
      components.push( ... Object.values( sysComponents ).flat() );
      for( const [prop, comps] of Object.entries( sysComponents ) ) {
        triples[ iri ][ `iop:${prop}` ] = comps.map( (c) => getId( c ) );
      }

    }
  }


  // add serialized triples
  for( const iri in triples ) {

    result.push( `\n${iri}` );

    const propResult = [];
    for( const prop in triples[iri] ) {
      propResult.push(
        PADDING + prop + ' \n' +
        triples[iri][prop]
          .map( (value) => PADDING + PADDING + value )
          .join( ' ,\n' )
      );
    }

    result.push(
      propResult
        .join( ' ;\n' )
    );
    result[ result.length - 1 ] += ' .';

  }

  // cleanup
  blankNodes.clear();

  return result.join( '\n' );

}



/**
 *
 * @param {Object<string, Array<string>}  result    the intermediate result for this concept
 * @param {Concept}                       concept   the concept to serialize
 */
function addCommonProperties( result, concept ) {

  // label
  const labels = literals( concept._label, literal );
  if( labels.length > 0 ) {
    result[ 'rdfs:label' ] = labels;
  }

  // description
  const comments = literals( concept._comment, longLiteral );
  if( comments.length > 0 ) {
    result[ 'rdfs:comment' ] = comments;
  }

}



/**
 * retrieve an identifier for the given concept to be used within the turtle serialization
 * this may be either of
 * - a prefixed IRI using given namespaces
 * - a full IRI including brackets
 * - a blank node identifier
 * @param   {import('./models').Concept}    c             concept
 * @returns {string}
 */
function getId( c ) {

  // get IRI
  const iri = c.getIri();

  if( !c.isBlank() && iri ) {

    // try to prefix IRI, where the rest is a plain name: anything else may not read back
    const prefix = Object.entries( namespaces )
      .find( ([_, namespace]) => iri.startsWith( namespace ) && /^\w[\w-]*$/.test( iri.slice( namespace.length ) ) );

    if( prefix ) {
      return `${prefix[0]}:${iri.slice( prefix[1].length )}`;
    } else {
      return `<${iri}>`;
    }

  } else {

    // create blank node identifier, if there was none
    if( !blankNodes.has( c ) ) {
      blankNodes.set( c, `_:b${blankNodes.size}` );
    }

    // return memorizes identifier
    return blankNodes.get( c );

  }

}



/**
 * serialize a single constraint
 * @param   {Constraint}                    constraint
 * @returns {Array<string>}
 */
function serializeConstraint( constraint ) {
  const result = [];

  const common = {};
  addCommonProperties( common, constraint );
  for( const prop in common ) {
    result.push( `${PADDING} ${prop} ${common[prop].join( ' , ' )} ;` );
  }

  result.push( `${PADDING} iop:constrains ${constraint.getEntities().map( (e) => getId( e ))} ;` );

  result.push(']');
  return '[ a iop:Constraint ;\n' +
    result
      .map( (line) => PADDING + PADDING + line )
      .join( '\n' );

}
