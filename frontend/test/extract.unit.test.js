import { assert, beforeAll, describe, inject, test } from 'vitest';

import extract from '../src/lib/extract.js';
import { Constraint, Entity, Property, shownLanguage, Variable } from '../src/model/models.js';



describe( 'extract', () => {

  // get fixtures
  const turtles = inject( 'ttl' );


  test( 'extracts all components of a minimal entry', async function(){

    // get entities
    const result = await extract( turtles['test\\_fixture\\example1.ttl'] );

    // structural validation
    assert.isArray( result, 'should return an array' );
    assert.equal( result.length, 1, 'should contain a single Variable' );
    const variable = result[0];
    assert.instanceOf( variable,                        Variable, 'should be instance of Variable' );
    assert.instanceOf( variable.getProperty(),          Property, 'should return a Property' );
    assert.instanceOf( variable.getObjectOfInterest(),  Entity,   'should return an ObjectOfInterest' );
    assert.equal( variable.getConstraints().length,     0, 'should contain no Constraint' );
    assert.equal( variable.getContextObjects().length,  0, 'should contain no ContextObject' );
    assert.equal( variable.getMatrix(),                 null, 'should contain no Matrix' );

    // labels
    assert.equal( variable.getLabel(),                        'Height of a tree',   'should contain the correct label for the Variable' );
    assert.equal( variable.getProperty().getLabel(),          'Height',             'should contain the correct label for the Property' );
    assert.equal( variable.getObjectOfInterest().getLabel(),  'a biological tree',  'should contain the correct label for the ObjectOfInterest' );

  }, 10_000 );



  test( 'a component linked to another IRI loses the short form of the one before', async function(){
    const [ variable ] = await extract( `
      @prefix iop: <https://w3id.org/iadopt/ont/> .
      @prefix wd:  <https://www.wikidata.org/entity/> .
      <https://example.org/variable> a iop:Variable ; iop:hasProperty wd:Q11466 .
      wd:Q11466 a iop:Property .
    ` );
    const property = variable.getProperty();
    assert.equal( property.getShortIri(), 'wd:Q11466' );

    property.setIri( 'https://example.org/other' );

    assert.isNull( property.getShortIri() );
  }, 10_000 );



  test( 'shows the English text, else one without a language, another English one, or the first language by name', () => {
    const shown = (...languages) => shownLanguage( Object.fromEntries( languages.map( (language) => [ language, 'a text' ] ) ) );
    assert.deepEqual(
      [ shown( 'de', '', 'en-GB', 'en' ), shown( 'de', 'en-GB', '' ), shown( 'de', 'en-GB' ), shown( 'fr', 'de' ), shown() ],
      [ 'en', '', 'en-GB', 'de', undefined ]
    );
  } );



  test( 'reads the descriptions of components, system parts and constraints', async function(){

    const [ variable ] = await extract( `
      @prefix iop:  <https://w3id.org/iadopt/ont/> .
      @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
      <https://example.org/variable> a iop:Variable ;
        rdfs:label "variable" ;
        rdfs:comment "about the variable" ;
        iop:hasProperty <https://example.org/property> ;
        iop:hasObjectOfInterest <https://example.org/entity> ;
        iop:hasMatrix <https://example.org/matrix> ;
        iop:hasConstraint _:constraint .
      <https://example.org/property> a iop:Property ; rdfs:label "property" ; rdfs:comment "about the property" .
      <https://example.org/entity> a iop:Entity ; rdfs:label "entity" ; rdfs:comment "über das Objekt"@de .
      <https://example.org/matrix> a iop:Entity, iop:SymmetricSystem ; rdfs:label "matrix" ; iop:hasPart <https://example.org/part> .
      <https://example.org/part> a iop:Entity ; rdfs:label "part" ; rdfs:comment "about the part" .
      _:constraint a iop:Constraint ; rdfs:label "constraint" ; rdfs:comment "about the constraint" ;
        iop:constrains <https://example.org/entity> .
    ` );

    const part = Object.values( variable.getMatrix().getComponents() ).flat()[0];
    assert.equal( variable.getComment(),                      'about the variable',   'should contain the description of the Variable' );
    assert.equal( variable.getProperty().getComment(),        'about the property',   'should contain the description of the Property' );
    assert.equal( variable.getObjectOfInterest().getComment(), 'über das Objekt',     'should keep a description in another language' );
    assert.equal( part.getComment(),                          'about the part',       'should contain the description of a system part' );
    assert.equal( variable.getConstraints()[0].getComment(),  'about the constraint', 'should contain the description of the Constraint' );

  }, 10_000 );



  test( 'extracts all components of an entry with blank node constraints', async function(){

    // get entities
    const result = await extract( turtles['test\\_fixture\\example2.ttl'] );

    // structural validation
    assert.isArray( result, 'should return an array' );
    assert.equal( result.length, 1, 'should contain a single Variable' );
    const variable = result[0];
    assert.instanceOf( variable,                        Variable, 'should be instance of Variable' );
    assert.instanceOf( variable.getProperty(),          Property, 'should return a Property' );
    assert.instanceOf( variable.getObjectOfInterest(),  Entity,   'should return an ObjectOfInterest' );
    assert.instanceOf( variable.getMatrix(),            Entity,   'should return a Matrix' );
    assert.equal( variable.getContextObjects().length,  1, 'should contain exactly one ContextObject' );
    assert.isOk( variable.getContextObjects().every( (c) => c instanceof Entity ), 'should only return instances of Entity for context objects' );
    assert.equal( variable.getConstraints().length,     1, 'should contain exactly one Constraint' );
    assert.isOk( variable.getConstraints().every( (c) => c instanceof Constraint ), 'should only return instances of Constraint for constraints' );
    assert.isOk( variable.getConstraints().every( (c) => c.getEntities().length > 0), 'should have at least one constrained Entity for each Constraint' );

    // labels
    assert.equal( variable.getLabel(),                        'concentration of endosulfane sulfate in wet flesh of ostrea edulis',
                  'should contain the correct label for the Variable' );
    assert.equal( variable.getProperty().getLabel(),          'Concentration',
                  'should contain the correct label for the Property' );
    assert.equal( variable.getObjectOfInterest().getLabel(),  'endosulfan sulfate',
                  'should contain the correct label for the ObjectOfInterest' );
    assert.equal( variable.getMatrix().getLabel(),            'flesh',
                  'should contain the correct label for the Matrix' );
    assert.equal( variable.getContextObjects()[0].getLabel(), 'Ostrea edulis',
                  'should contain the correct label for the ContextObject' );
    assert.equal( variable.getConstraints()[0].getLabel(),    'wet',
                  'should contain the correct label for the Constraint' );

  } );



  test( 'extracts all components of an entry with symmetric systems using blank nodes as components', async function(){

    // get entities
    const result = await extract( turtles['test\\_fixture\\example3_asymSys_bnode.ttl'] );

    // structural validation
    const variable = result[0];
    assert.instanceOf( variable,                        Variable, 'should be instance of Variable' );
    assert.instanceOf( variable.getProperty(),          Property, 'should return a Property' );
    assert.instanceOf( variable.getObjectOfInterest(),  Entity,   'should return an ObjectOfInterest' );
    const ooi = variable.getObjectOfInterest();
    assert.isOk( ooi.isSystem() && ooi.isSymmetricSystem(), 'should have the ObjectOfInterest as SymmetricSystem' );
    const comps = ooi.getComponents();
    assert.sameMembers( Object.keys( comps ), [ 'hasPart' ], 'should have only `hasPart` for components of OoI' );
    assert.equal( comps['hasPart'].length, 2, 'should have two components for the OoI' );
    assert.isOk( comps['hasPart'][0] !== comps['hasPart'][1], 'should have two disjoint components' );

    // labels
    assert.sameMembers( comps['hasPart'].map( (c) => c.getLabel() ),
                        ['position of grid cell', 'position of the radial antenna' ],
                        'should have proper labels for both components' );

  } );

});


