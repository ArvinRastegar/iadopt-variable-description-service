import { assert, describe, test } from 'vitest';

import mergeCurrentTurtle from '../src/lib/mergeCurrentTurtle.js';
import { parseRDF } from '../src/lib/parse.js';
import { Variable } from '../src/model/models.js';
import extract, { MEMBER_OF, NS } from '../src/lib/extract.js';
import { applyEdit, fieldsOf } from '../src/lib/iadopt/editing';

const VARIABLE_IRI = 'https://example.org/variable';
const DCT_TITLE = 'http://purl.org/dc/terms/title';

const CURRENT_TURTLE = `@prefix iop: <${NS.iop}> .
@prefix rdfs: <${NS.rdfs}> .
@prefix skos: <${NS.skos}> .
@prefix dct: <http://purl.org/dc/terms/> .

<${VARIABLE_IRI}>
    a iop:Variable ;
    rdfs:label "Original main label" ;
    skos:prefLabel "Original preferred label" ;
    skos:altLabel "Formula-generated alternative label" ;
    dct:title "Preserved metadata" .
`;

/** What a subject has under a predicate, as N3 writes it: "text" for a plain string, else with its language or datatype. */
async function objectsFor( turtle, predicateIri, subjectIri = VARIABLE_IRI ) {
  const { store } = await parseRDF( turtle );
  return store
    .getQuads( subjectIri, predicateIri, null, null )
    .map( (entry) => entry.object.id );
}

describe( 'mergeCurrentTurtle', () => {

  test( 'keeps entity descriptions when another component is edited', async () => {
    const turtle = `@prefix iop: <${NS.iop}> .
@prefix rdfs: <${NS.rdfs}> .

<${VARIABLE_IRI}>
    a iop:Variable ;
    rdfs:label "variable" ;
    iop:hasProperty <https://example.org/property> ;
    iop:hasObjectOfInterest <https://example.org/entity> .
<https://example.org/property> a iop:Property ; rdfs:label "property" .
<https://example.org/entity> a iop:Entity ; rdfs:label "entity" ; rdfs:comment "about the entity" .
`;
    const [ variable ] = await extract( turtle );
    const fields = { label: 'renamed property', iri: 'https://example.org/property', comment: '' };

    const updated = await mergeCurrentTurtle( turtle, variable, applyEdit( variable.getProperty(), fields ) );
    const { store } = await parseRDF( updated );
    const texts = (iri, predicate) => store.getQuads( iri, predicate, null, null ).map( (quad) => quad.object.value );
    assert.deepEqual( texts( 'https://example.org/property', NS.rdfs + 'label' ), [ 'renamed property' ] );
    assert.deepEqual( texts( 'https://example.org/entity', NS.rdfs + 'comment' ), [ 'about the entity' ] );
  }, 10_000 );

  test( 'synchronizes all Variable labels after an explicit Variable label edit', async () => {
    const variable = new Variable({
      iri: VARIABLE_IRI,
      label: 'Manually edited label',
    });

    const updated = await mergeCurrentTurtle(
      CURRENT_TURTLE,
      variable,
      { comp: variable, label: '', comment: null }
    );

    assert.deepEqual( await objectsFor( updated, NS.rdfs + 'label' ), ['"Manually edited label"'] );
    assert.deepEqual( await objectsFor( updated, NS.skos + 'prefLabel' ), ['"Manually edited label"'] );
    assert.deepEqual( await objectsFor( updated, NS.skos + 'altLabel' ), ['"Manually edited label"'] );
    assert.deepEqual( await objectsFor( updated, DCT_TITLE ), ['"Preserved metadata"'] );
  } );

  test( 'writes an edited Variable description into both rdfs:comment and skos:definition', async () => {
    const turtle = `@prefix iop: <${NS.iop}> .
@prefix rdfs: <${NS.rdfs}> .
@prefix skos: <${NS.skos}> .

<${VARIABLE_IRI}>
    a iop:Variable ;
    rdfs:label "soil air capacity" ;
    rdfs:comment "soil air capacity" ;
    skos:definition "soil air capacity (%)" .
`;
    const [ variable ] = await extract( turtle );
    const fields = { label: variable.getLabel(), iri: variable.getIri(), comment: 'Air capacity of the soil, in percent' };

    const updated = await mergeCurrentTurtle( turtle, variable, applyEdit( variable, fields ) );

    assert.deepEqual( await objectsFor( updated, NS.rdfs + 'comment' ), ['"Air capacity of the soil, in percent"'] );
    assert.deepEqual( await objectsFor( updated, NS.skos + 'definition' ), ['"Air capacity of the soil, in percent"'] );
  }, 10_000 );

  test( 'a save that leaves the Variable description unchanged does not touch skos:definition', async () => {
    const turtle = `@prefix iop: <${NS.iop}> .
@prefix rdfs: <${NS.rdfs}> .

<${VARIABLE_IRI}>
    a iop:Variable ;
    rdfs:label "soil air capacity" ;
    rdfs:comment "Air capacity of the soil" .
`;
    const [ variable ] = await extract( turtle );
    const fields = { label: 'Soil air capacity', iri: variable.getIri(), comment: variable.getComment() };

    const updated = await mergeCurrentTurtle( turtle, variable, applyEdit( variable, fields ) );

    assert.deepEqual( await objectsFor( updated, NS.rdfs + 'label' ), ['"Soil air capacity"'] );
    assert.deepEqual( await objectsFor( updated, NS.skos + 'definition' ), [] );
  }, 10_000 );

  test( 'writes the sets chosen for the Variable, and keeps what the file says about a set or a component', async () => {
    const turtle = `@prefix iop: <${NS.iop}> .
@prefix rdfs: <${NS.rdfs}> .

<${VARIABLE_IRI}> a iop:Variable ;
    iop:hasMatrix <https://example.org/soil> ;
    <${MEMBER_OF}> <https://example.org/set/left> , <https://example.org/set/kept> .
<https://example.org/soil> a iop:Entity ; rdfs:label "soil" ; <${MEMBER_OF}> <https://example.org/set/soils> .
<https://example.org/set/kept> a iop:VariableSet ; rdfs:label "kept set" .
`;
    const [ variable ] = await extract( turtle );
    const fields = fieldsOf( variable );
    assert.sameMembers( fields.sets, [ 'https://example.org/set/left', 'https://example.org/set/kept' ] );
    const sets = [ 'https://example.org/set/kept', 'https://example.org/set/joined' ];

    const updated = await mergeCurrentTurtle( turtle, variable, applyEdit( variable, { ... fields, iri: 'https://example.org/renamed', sets } ) );

    assert.sameMembers( await objectsFor( updated, MEMBER_OF, 'https://example.org/renamed' ), sets );
    assert.match( updated, /obo:RO_0002350/ );
    assert.deepEqual( await objectsFor( updated, MEMBER_OF ), [] );
    assert.deepEqual( await objectsFor( updated, MEMBER_OF, 'https://example.org/soil' ), [ 'https://example.org/set/soils' ] );
    assert.deepEqual( await objectsFor( updated, NS.rdfs + 'label', 'https://example.org/set/kept' ), [ '"kept set"' ] );
  }, 10_000 );

  test( 'preserves formula-generated SKOS labels during other visualizer edits', async () => {
    const variable = new Variable({
      iri: VARIABLE_IRI,
      label: 'Original main label',
      comment: 'Edited description',
    });

    const updated = await mergeCurrentTurtle( CURRENT_TURTLE, variable );

    assert.deepEqual( await objectsFor( updated, NS.skos + 'prefLabel' ), ['"Original preferred label"'] );
    assert.deepEqual(
      await objectsFor( updated, NS.skos + 'altLabel' ),
      ['"Formula-generated alternative label"']
    );
  } );

  test( 'changes only the edited text, and keeps every other one with its language', async () => {
    const turtle = `@prefix iop: <${NS.iop}> .
@prefix rdfs: <${NS.rdfs}> .
@prefix skos: <${NS.skos}> .

<${VARIABLE_IRI}>
    a iop:Variable ;
    rdfs:label "air temperature"@en , "Lufttemperatur"@de ;
    skos:prefLabel "Air temperature"@en , "Lufttemperatur"@de ;
    rdfs:comment "how warm the air is"@en , "wie warm die Luft ist"@de ;
    skos:definition "The temperature of the air"@en , "Die Temperatur der Luft"@de ;
    iop:hasObjectOfInterest _:system ;
    iop:hasConstraint [ a iop:Constraint ; rdfs:label "at the ground"@en , "am Boden"@de ; iop:constrains _:system ] .
_:system a iop:Entity , iop:SymmetricSystem ; rdfs:label "moist air"@en , "feuchte Luft"@de ;
    iop:hasPart <https://example.org/air> , <https://example.org/vapour> .
<https://example.org/air> a iop:Entity ; rdfs:label "air"@en , "Luft"@de ; rdfs:comment "a gas mixture"@en , "ein Gasgemisch"@de .
<https://example.org/vapour> a iop:Entity ; rdfs:label "water vapour"@en , "Wasserdampf"@de .
`;
    const texts = async (ttl) => ( await parseRDF( ttl ) ).store
      .getQuads( null, null, null, null )
      .filter( ({ object }) => object.termType === 'Literal' )
      .map( ({ predicate, object }) => `${predicate.value.split( '#' ).pop()} "${object.value}"@${object.language}` )
      .sort();
    const [ variable ] = await extract( turtle );
    const fields = { label: 'Temperature of the air', iri: VARIABLE_IRI, comment: variable.getComment() };

    const updated = await mergeCurrentTurtle( turtle, variable, applyEdit( variable, fields ) );

    const expected = ( await texts( turtle ) )
      .filter( (text) => !/(label|prefLabel) "air temperature"@en/i.test( text ) )
      .concat( [ 'label', 'prefLabel', 'altLabel' ].map( (name) => `${name} "Temperature of the air"@en` ) )
      .sort();
    assert.deepEqual( await texts( updated ), expected );
  }, 10_000 );

  test( 'the next reading shows what was typed, whatever other texts the file has', async () => {
    const turtle = `@prefix iop: <${NS.iop}> .
@prefix rdfs: <${NS.rdfs}> .
@prefix skos: <${NS.skos}> .

<${VARIABLE_IRI}> a iop:Variable ;
    iop:hasProperty <https://example.org/heat> ;
    iop:hasMatrix <https://example.org/soil> .
<https://example.org/heat> a iop:Property ; rdfs:label "chaleur"@fr , "Wärme"@de ; rdfs:comment "énergie"@fr , "Energie"@de .
<https://example.org/soil> a iop:Entity ; rdfs:label "soil" ; skos:prefLabel "soil" ; rdfs:comment "earth" ; rdfs:description "earth" ; skos:definition "earth" .
`;
    for( const component of [ 'getProperty', 'getMatrix' ] ) {
      const [ variable ] = await extract( turtle );
      const fields = { label: 'typed label', iri: variable[ component ]().getIri(), comment: 'typed description' };

      const updated = await mergeCurrentTurtle( turtle, variable, applyEdit( variable[ component ](), fields ) );

      const [ again ] = await extract( updated );
      assert.deepEqual( [ again[ component ]().getLabel(), again[ component ]().getComment() ], [ fields.label, fields.comment ] );
    }
  }, 10_000 );

  test( 'writes only the prefixes of the file that is open', async () => {
    const turtle = (prefix) => CURRENT_TURTLE.replace( '@prefix dct:', `@prefix ${prefix}: <https://${prefix}.example/> .\n@prefix dct:` );
    await extract( turtle( 'first' ) );
    const [ variable ] = await extract( turtle( 'second' ) );

    const updated = await mergeCurrentTurtle( turtle( 'second' ), variable );

    assert.include( updated, '@prefix second: <https://second.example/>' );
    assert.notInclude( updated, 'first.example' );
  }, 10_000 );

  test( 'saves a file whose prefix covers only the start of a component’s IRI, or whose definition is an IRI', async () => {
    const turtle = `@prefix iop: <${NS.iop}> .
@prefix skos: <${NS.skos}> .
@prefix w: <https://example.org/> .

<${VARIABLE_IRI}> a iop:Variable ;
    skos:definition <https://example.org/definition> ;
    iop:hasProperty <https://example.org/of/heat> .
<https://example.org/of/heat> a iop:Property .
`;
    const [ variable ] = await extract( turtle );
    const fields = { label: 'heat', iri: 'https://example.org/of/heat', comment: '' };

    const updated = await mergeCurrentTurtle( turtle, variable, applyEdit( variable.getProperty(), fields ) );

    const { store } = await parseRDF( updated );
    assert.equal( store.countQuads( 'https://example.org/of/heat', NS.rdfs + 'label', null, null ), 1 );
    assert.deepEqual( await objectsFor( updated, NS.skos + 'definition' ), [ 'https://example.org/definition' ] );
    assert.deepEqual( await objectsFor( updated, NS.rdfs + 'comment' ), [ '"https://example.org/definition"' ] );
  }, 10_000 );


  test( 'a typed definition replaces an IRI in its place, and a constraint keeps its text beside one', async () => {
    const turtle = `@prefix iop: <${NS.iop}> .
@prefix rdfs: <${NS.rdfs}> .
@prefix skos: <${NS.skos}> .

<${VARIABLE_IRI}> a iop:Variable ;
    rdfs:comment <https://example.org/comment> ;
    skos:definition <https://example.org/definition> ;
    iop:hasProperty <https://example.org/heat> ;
    iop:hasConstraint [ a iop:Constraint ; rdfs:label "upper layer" , <https://example.org/label> ; rdfs:comment "the top 10 cm" ;
        skos:definition <https://example.org/upper-layer> ; iop:constrains <https://example.org/heat> ] .
<https://example.org/heat> a iop:Property ; rdfs:label "heat" .
`;
    const [ variable ] = await extract( turtle );
    const fields = { label: '', iri: VARIABLE_IRI, comment: 'How warm it is' };

    const updated = await mergeCurrentTurtle( turtle, variable, applyEdit( variable, fields ) );

    const { store } = await parseRDF( updated );
    assert.deepEqual( await objectsFor( updated, NS.rdfs + 'comment' ), [ '"How warm it is"' ] );
    assert.deepEqual( await objectsFor( updated, NS.skos + 'definition' ), [ '"How warm it is"' ] );
    assert.includeMembers( store.getQuads( null, null, null, null ).map( ({ object }) => object.value ), [ 'upper layer', 'the top 10 cm' ] );
  }, 10_000 );

  test( 'an edited component keeps the link it has as definition, and is renamed at every place that uses it', async () => {
    const water = 'https://example.org/water';
    const turtle = `@prefix iop: <${NS.iop}> .
@prefix rdfs: <${NS.rdfs}> .
@prefix skos: <${NS.skos}> .

<${VARIABLE_IRI}> a iop:Variable ;
    iop:hasObjectOfInterest <${water}> ;
    iop:hasMatrix <https://example.org/pond> .
<https://example.org/pond> a iop:Entity , iop:AsymmetricSystem ; iop:hasSource <${water}> ; iop:hasTarget <https://example.org/air> .
<${water}> a iop:Entity ; rdfs:label "water" ; rdfs:comment "liquid H2O" ; skos:definition <https://example.org/definition> .
<https://example.org/air> a iop:Entity ; rdfs:label "air" .
`;
    const [ variable ] = await extract( turtle );
    const fields = { label: 'groundwater', iri: water, comment: 'water below the ground' };

    const updated = await mergeCurrentTurtle( turtle, variable, applyEdit( variable.getObjectOfInterest(), fields ) );

    assert.deepEqual( await objectsFor( updated, NS.rdfs + 'label', water ), [ '"groundwater"' ] );
    assert.deepEqual( await objectsFor( updated, NS.rdfs + 'comment', water ), [ '"water below the ground"' ] );
    assert.deepEqual( await objectsFor( updated, NS.skos + 'definition', water ), [ 'https://example.org/definition' ] );
  }, 10_000 );

  test( 'an edited constraint leaves nothing behind at the IRI its file gave it', async () => {
    const turtle = `@prefix iop: <${NS.iop}> .
@prefix rdfs: <${NS.rdfs}> .

<${VARIABLE_IRI}> a iop:Variable ; iop:hasProperty <https://example.org/flow> ; iop:hasConstraint <https://example.org/daily> .
<https://example.org/flow> a iop:Property ; rdfs:label "flow" .
<https://example.org/daily> a iop:Constraint ; rdfs:label "daily" ; iop:constrains <https://example.org/flow> .
`;
    const [ variable ] = await extract( turtle );
    const [ constraint ] = variable.getConstraints();
    const fields = { label: 'monthly', iri: constraint.getIri(), comment: '' };

    const updated = await mergeCurrentTurtle( turtle, variable, applyEdit( constraint, fields ) );

    const { store } = await parseRDF( updated );
    assert.equal( store.countQuads( 'https://example.org/daily', null, null, null ), 0 );
    assert.equal( store.countQuads( null, NS.rdfs + 'label', '"monthly"', null ), 1 );
  }, 10_000 );

} );
