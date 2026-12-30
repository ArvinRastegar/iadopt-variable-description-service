import { readFileSync } from 'node:fs';
import { assert, describe, inject, test } from 'vitest';

import extract from '../src/lib/extract.js';
import parseJSONLD from '../src/model/parseJSONLD.js';



/** JSON-LD saying what the .ttl fixture of the same name says; the embeddable viewer (remote.html) reads this form. */
const jsonld = ( name ) => JSON.parse( readFileSync( new URL( `./_fixture/${name}.jsonld`, import.meta.url ), 'utf8' ) );


describe( 'parseJSONLD', () => {

  // get fixtures
  const turtles = inject( 'ttl' );


  test( 'reads the same Variable as the Turtle does', async function(){

    const [before] = await extract( turtles['test\\_fixture\\issue008.ttl'] );
    assert.ok( before.getObjectOfInterest().isBlank(), 'should have a blank node OoI in the Turtle' );

    // action
    const after = parseJSONLD( jsonld( 'issue008' ) );

    // validation
    assert.equal( after.getLabel(), before.getLabel(), 'should keep the Variable label intact' );

    const beforeOoi = before.getObjectOfInterest();
    const afterOoI = after.getObjectOfInterest();
    assert.equal( afterOoI.isBlank(), beforeOoi.isBlank(), 'should keep the blank-node-characteristic of entities' );
    assert.isUndefined( afterOoI.getLabel(), 'should not have a label for the OoI' );

    const beforeProp = before.getProperty();
    const afterProp = after.getProperty();
    assert.equal( afterProp.getLabel(), beforeProp.getLabel(),  'should keep the label of the Property' );
    assert.equal( afterProp.getIri(),   beforeProp.getIri(),    'should keep the IRI of the Property' );

  });



  test( 'can handle blank nodes in Entities', () => {

    const variable = parseJSONLD( jsonld( 'issue010' ) );

    assert.isOk( variable.getObjectOfInterest().isBlank(),  'should have blank node OoI' );
    assert.isOk( variable.getMatrix().isBlank(),            'should have blank node Matrix' );
    assert.equal( variable.getObjectOfInterest().getConstraints().length, 1,  'should have a constraint on the OoI' );
    assert.equal( variable.getMatrix().getConstraints().length, 0,            'should have no constraint on the Matrix' );

  });


});
