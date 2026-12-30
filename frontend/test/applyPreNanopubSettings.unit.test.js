import { assert, describe, expect, test } from 'vitest';
import { Parser } from 'n3';

import extract from '../src/lib/extract.js';
import {
  applyCreatorOrcidToTurtle,
  applyPreNanopubSettingsToTurtle,
  applyPublishedNames,
  normalizeOrcid,
  readCreatorOrcidFromTurtle,
  validatePreNanopubTurtle,
} from '../src/lib/applyPreNanopubSettingsToTurtle.js';

const OPTIONS = {
  creatorOrcid: '0009-0006-1978-4302',
  conformsToUri: 'https://w3id.org/np/RA5MTl9GFH-QuuBHYEA2hOtxOMOV4-jrhtdx5lOy9CAQE',
  createdWithLabel: 'LLM-assisted I-ADOPT variable generation',
  createdAt: new Date( '2026-06-18T09:47:20Z' ),
};

const NORMAL_TURTLE = `# The original comment must survive.
@prefix iop: <https://w3id.org/iadopt/ont/> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> .
@prefix ex: <http://example.org/iadopt/challenge/> .

<http://example.org/Salinity>
    a
        iop:Variable ;
    rdfs:label
        "Salinity of sea surface water" ;
    rdfs:comment
        """Salt in water (g/kg) or PSU""" ;
    iop:hasObjectOfInterest
        _:b0 ;
    iop:hasMatrix
        <http://purl.obolibrary.org/obo/ENVO_01001581> ;
    iop:hasProperty
        <http://qudt.org/vocab/quantitykind/MassFraction> .

_:b0
    a
        iop:Entity ,
        iop:AsymmetricSystem ;
    iop:hasNumerator
        <http://purl.obolibrary.org/obo/CHEBI_24866> ;
    iop:hasDenominator
        <http://vocab.nerc.ac.uk/collection/S18/current/S1800021/> .

<http://purl.obolibrary.org/obo/ENVO_01001581>
    a iop:Entity ;
    rdfs:label "sea surface layer" .

<http://qudt.org/vocab/quantitykind/MassFraction>
    a iop:Property ;
    rdfs:label "mass fraction" .

<http://purl.obolibrary.org/obo/CHEBI_24866>
    a iop:Entity ;
    rdfs:label "salt" .

<http://vocab.nerc.ac.uk/collection/S18/current/S1800021/>
    a iop:Entity ;
    rdfs:label "water" .
`;

describe( 'applyPreNanopubSettingsToTurtle', () => {

  test( 'enriches normal pasted Turtle without replacing unrelated RDF', async () => {
    const updated = await applyPreNanopubSettingsToTurtle( NORMAL_TURTLE, OPTIONS );

    // unrelated content is preserved verbatim
    assert.include( updated, '# The original comment must survive.' );
    assert.include( updated, '"""Salt in water (g/kg) or PSU"""' );
    assert.include( updated, 'iop:hasObjectOfInterest' );
    assert.include( updated, 'iop:hasMatrix' );
    assert.include( updated, 'iop:hasProperty' );
    assert.include( updated, '_:b0' );
    assert.include( updated, 'iop:hasNumerator' );
    assert.include( updated, 'iop:hasDenominator' );

    // required nanopub metadata was added
    assert.include( updated, 'fdof:FAIRDigitalObject' );
    assert.include( updated, 'dct:creator orcid:0009-0006-1978-4302' );
    assert.include( updated, 'prov:wasAttributedTo orcid:0009-0006-1978-4302' );
    assert.include( updated, '"2026-06-18T09:47:20Z"^^xsd:dateTime' );

    // the labelless asymmetric system gets a derived rdfs:label written into the TTL itself,
    // as first part (numerator) + second part (denominator): "salt water"
    assert.include( updated, 'rdfs:label "salt water"' );

    // The non-resolvable example.org subject gets the draft IRI everywhere, whose placeholder
    // signing replaces, and dct:identifier is that IRI (not a string literal).
    const mintedUri = 'https://w3id.org/iadopt/variable/~~~ARTIFACTCODE~~~';
    assert.include( updated, `<${mintedUri}>` );
    assert.include( updated, `dct:identifier <${mintedUri}>` );
    assert.notInclude( updated, '<http://example.org/Salinity>' );
    assert.notInclude( updated, 'dct:identifier "iadopt-variable' );

    // each required prefix is declared exactly once
    for( const prefix of [ 'dct', 'fdof', 'orcid', 'pav', 'prov', 'xsd' ] ) {
      assert.equal(
        [... updated.matchAll( new RegExp( `@prefix\\s+${prefix}:`, 'g' ) )].length,
        1,
        `${prefix} should be declared once`
      );
    }

    // the enriched Turtle still visualizes: variable + matrix survive extraction (under the minted URI)
    const variables = await extract( updated );
    assert.equal( variables.length, 1 );
    assert.equal( variables[0].getIri(), mintedUri );
    assert.equal( variables[0].getMatrix().getLabel(), 'sea surface layer' );

    const validation = await validatePreNanopubTurtle( updated, OPTIONS );
    assert.equal( validation.variableUri, mintedUri );
  } );

  test( 'keeps the URI of the variable a new version is made of, and updates metadata without duplicates', async () => {
    const resolvableUri = 'https://w3id.org/iadopt/variable/20260618T112316-13';
    const enriched = `@prefix iop: <https://w3id.org/iadopt/ont/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix dct: <http://purl.org/dc/terms/> .
@prefix pav: <http://purl.org/pav/> .
@prefix prov: <http://www.w3.org/ns/prov#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix orcid: <https://orcid.org/> .
@prefix fdof: <https://w3id.org/fdof/ontology#> .

<${resolvableUri}>
    a fdof:FAIRDigitalObject, iop:Variable ;
    dct:conformsTo <https://example.org/old-profile> ;
    dct:identifier "iadopt-variable-20260618T112316-13" ;
    dct:created "2025-01-01T00:00:00Z"^^xsd:dateTime ;
    dct:creator orcid:0009-0006-1978-4302 ;
    pav:createdWith "Old generator" ;
    prov:wasAttributedTo orcid:0009-0006-1978-4302 ;
    rdfs:comment "keep this value" .
`;
    const updated = await applyPreNanopubSettingsToTurtle( enriched, {
      ... OPTIONS,
      keepVariableUri: resolvableUri,
      creatorOrcid: 'https://orcid.org/0000-0003-2195-3997',
    } );

    // the already-resolvable subject is preserved (not re-minted)
    assert.include( updated, `<${resolvableUri}>` );
    assert.include( updated, 'rdfs:comment "keep this value"' );
    assert.notInclude( updated, 'https://example.org/old-profile' );
    assert.notInclude( updated, '"Old generator"' );
    assert.notInclude( updated, 'orcid:0009-0006-1978-4302' );
    assert.include( updated, 'orcid:0000-0003-2195-3997' );

    // the string-literal identifier is upgraded to the resolvable IRI, exactly once
    assert.include( updated, `dct:identifier <${resolvableUri}>` );
    assert.notInclude( updated, 'dct:identifier "iadopt-variable-20260618T112316-13"' );
    assert.equal( [... updated.matchAll( /dct:identifier\b/g )].length, 1 );
    assert.equal( [... updated.matchAll( /dct:creator\b/g )].length, 1 );
    assert.equal( [... updated.matchAll( /prov:wasAttributedTo\b/g )].length, 1 );
    assert.equal( [... updated.matchAll( /@prefix\s+dct:/g )].length, 1 );

    // a copy of it is another variable, made today
    const copied = await applyPreNanopubSettingsToTurtle( enriched, OPTIONS );
    assert.include( copied, 'dct:identifier <https://w3id.org/iadopt/variable/~~~ARTIFACTCODE~~~>' );
    assert.include( copied, 'dct:created "2026-06-18T09:47:20Z"^^xsd:dateTime' );
    assert.notInclude( copied, `<${resolvableUri}>` );
    assert.notInclude( copied, '2025-01-01T00:00:00Z' );
  } );

  test( 'mints a resolvable URI and rewrites every reference to a non-resolvable subject', async () => {
    const pasted = `@prefix iop: <https://w3id.org/iadopt/ont/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix fdof: <https://w3id.org/fdof/ontology#> .
@prefix ex: <http://example.org/> .

ex:Temperature
    a fdof:FAIRDigitalObject, iop:Variable ;
    rdfs:label "Air temperature" ;
    iop:hasProperty ex:Prop .

ex:Prop a iop:Property ; rdfs:label "temperature" .

# A statement that references the variable as an object must also be rewritten:
ex:Temperature rdfs:seeAlso ex:Temperature .
`;
    const mintedUri = 'https://w3id.org/iadopt/variable/~~~ARTIFACTCODE~~~';
    const updated = await applyPreNanopubSettingsToTurtle( pasted, OPTIONS );

    assert.notInclude( updated, 'ex:Temperature' );
    assert.notInclude( updated, '<http://example.org/Temperature>' );
    assert.include( updated, `<${mintedUri}>` );
    assert.include( updated, `dct:identifier <${mintedUri}>` );
    // unrelated example.org terms are untouched
    assert.include( updated, 'ex:Prop' );
    // both the subject occurrences and the object reference were renamed
    assert.isAtLeast( [... updated.matchAll( new RegExp( `<${mintedUri}>`, 'g' ) )].length, 3 );

    const variables = await extract( updated );
    assert.equal( variables.length, 1 );
    assert.equal( variables[0].getIri(), mintedUri );
  } );

  test( 'rejects invalid ORCIDs before changing Turtle', async () => {
    await expect(
      applyPreNanopubSettingsToTurtle( NORMAL_TURTLE, {
        ... OPTIONS,
        creatorOrcid: '0009-0006-1978-4303',
      } ),
    ).rejects.toThrow( /check digit/i );

    await expect(
      applyPreNanopubSettingsToTurtle( NORMAL_TURTLE, {
        ... OPTIONS,
        creatorOrcid: 'not-an-orcid',
      } ),
    ).rejects.toThrow( /valid ORCID/i );

    // ORCID normalization accepts both forms
    assert.equal(
      normalizeOrcid( 'https://orcid.org/0009-0006-1978-4302' ),
      'https://orcid.org/0009-0006-1978-4302'
    );
    assert.equal(
      normalizeOrcid( '0009-0006-1978-4302' ),
      'https://orcid.org/0009-0006-1978-4302'
    );

    // the source string is untouched
    assert.include( NORMAL_TURTLE, '# The original comment must survive.' );
  } );

  test( 'a draft keeps the placeholder in its variable and its parts until publishing', async () => {
    const draftUri = 'https://w3id.org/iadopt/variable/~~~ARTIFACTCODE~~~';
    const draft = NORMAL_TURTLE
      .replaceAll( '<http://example.org/Salinity>', `<${draftUri}>` )
      .replaceAll( '_:b0', `<${draftUri}#hasObjectOfInterest>` );
    const updated = await applyPreNanopubSettingsToTurtle( draft, OPTIONS );

    assert.include( updated, `dct:identifier <${draftUri}>` );
    assert.include( updated, `iop:hasObjectOfInterest\n        <${draftUri}#hasObjectOfInterest>` );
    assert.equal( ( await validatePreNanopubTurtle( updated, OPTIONS ) ).variableUri, draftUri );
  } );

  test( 'a published draft and its parts get the published names, and nothing else changes', async () => {
    const draftUri = 'https://w3id.org/iadopt/variable/~~~ARTIFACTCODE~~~';
    const published = 'https://w3id.org/iadopt/variable/RA2_rVPGgTGzlTikdhtRbmQRvppCvXUY5PTNAtJGuVx68';
    const turtle = NORMAL_TURTLE
      .replaceAll( '<http://example.org/Salinity>', `<${draftUri}>` )
      .replaceAll( '_:b0', `<${draftUri}#hasObjectOfInterest>` );

    const renamed = await applyPublishedNames( turtle, published );
    assert.equal( renamed, turtle.replaceAll( draftUri, published ) );
    assert.equal( await applyPublishedNames( renamed, published ), renamed );

    // Parts written with a prefix too, also when one name continues another after a dot.
    const own = `@prefix own: <${draftUri}#> .\n${turtle}\nown:part <http://www.w3.org/2000/01/rdf-schema#seeAlso> own:part.of.it.`;
    const line = ( await applyPublishedNames( own, published ) ).split( '\n' ).at( -1 );
    assert.equal( line, `<${published}#part> <http://www.w3.org/2000/01/rdf-schema#seeAlso> <${published}#part.of.it>.` );

    // All in one line, where no # but a comment's own ends it; and a prefix for the variable itself keeps its declaration.
    const oneLine = (variable, part) => '@prefix iop: <https://w3id.org/iadopt/ont/> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . '
      + `@prefix ex: <http://example.org/> . @prefix this: <${draftUri}> . ${variable} a iop:Variable ; rdfs:label"see http://example.org/#1" , `
      + `"v"^^<http://www.w3.org/2001/XMLSchema#string> ; rdfs:seeAlso ex:a\\#b , ${part} .`;
    assert.equal( await applyPublishedNames( oneLine( 'this:', `<${draftUri}#part>` ), published ), oneLine( `<${published}>`, `<${published}#part>` ) );

    // A name that is not found, as this one relative to a base: then all of them stay.
    const relative = `@base <https://w3id.org/iadopt/variable/> .\n${turtle}\n<~~~ARTIFACTCODE~~~#part> <http://www.w3.org/2000/01/rdf-schema#seeAlso> <> .`;
    assert.equal( await applyPublishedNames( relative, published ), relative );
  } );

  test( 'a new version keeps its published IRI; anyone else’s published IRI gets a draft IRI', async () => {
    const published = 'https://w3id.org/iadopt/variable/RA2_rVPGgTGzlTikdhtRbmQRvppCvXUY5PTNAtJGuVx68';
    const turtle = NORMAL_TURTLE.replaceAll( '<http://example.org/Salinity>', `<${published}>` );

    const kept = await applyPreNanopubSettingsToTurtle( turtle, { ... OPTIONS, keepVariableUri: published } );
    assert.include( kept, `dct:identifier <${published}>` );
    assert.notInclude( kept, '~~~ARTIFACTCODE~~~' );
    assert.equal( ( await validatePreNanopubTurtle( kept, { ... OPTIONS, keepVariableUri: published } ) ).variableUri, published );

    // Without the IRI to keep, as for a copy, it is not this work's to publish.
    const copied = await applyPreNanopubSettingsToTurtle( turtle, OPTIONS );
    assert.include( copied, 'dct:identifier <https://w3id.org/iadopt/variable/~~~ARTIFACTCODE~~~>' );
    assert.notInclude( copied, published );
    await expect( validatePreNanopubTurtle( kept, OPTIONS ) ).rejects.toThrow( /resolvable variable URI/ );
  } );

  test( 'validatePreNanopubTurtle rejects un-enriched Turtle', async () => {
    await expect(
      validatePreNanopubTurtle( NORMAL_TURTLE, OPTIONS ),
    ).rejects.toThrow( /not ready for nanopublication/i );
  } );

  test( 'writes a symmetric system label from its parts in order', async () => {
    const symmetric = `@prefix iop: <https://w3id.org/iadopt/ont/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix ex: <http://example.org/> .

ex:Diff a iop:Variable ;
    rdfs:label "Temperature difference" ;
    iop:hasObjectOfInterest _:s ;
    iop:hasProperty ex:Prop .

_:s a iop:Entity, iop:SymmetricSystem ;
    iop:hasPart ex:Air, ex:Sea .

ex:Air a iop:Entity ; rdfs:label "air" .
ex:Sea a iop:Entity ; rdfs:label "sea" .
ex:Prop a iop:Property ; rdfs:label "temperature" .
`;
    const updated = await applyPreNanopubSettingsToTurtle( symmetric, OPTIONS );
    assert.include( updated, 'rdfs:label "air sea"' );
  } );

  test( 'names a system by the labels of its parts that the page shows', async () => {
    const translated = `@prefix iop: <https://w3id.org/iadopt/ont/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix ex: <http://example.org/> .

ex:V a iop:Variable ; rdfs:label "Water in topsoil" ; iop:hasObjectOfInterest _:s ; iop:hasProperty ex:Prop .
_:s a iop:Entity, iop:AsymmetricSystem ; iop:hasNumerator ex:Water ; iop:hasDenominator ex:Soil .
ex:Water a iop:Entity ; rdfs:label # the solvent
  "water"@en, "Wasser"@de .
ex:Soil a iop:Entity ; rdfs:label "Oberboden"@de, # German
  "topsoil"@en .
ex:Prop a iop:Property ; rdfs:label "content" .
`;
    const updated = await applyPreNanopubSettingsToTurtle( translated, OPTIONS );
    assert.include( updated, 'rdfs:label "water topsoil"' );
  } );

  test( 'does not overwrite an existing system label', async () => {
    const labelled = `@prefix iop: <https://w3id.org/iadopt/ont/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix ex: <http://example.org/> .

ex:V a iop:Variable ;
    rdfs:label "Some variable" ;
    iop:hasObjectOfInterest _:s ;
    iop:hasProperty ex:Prop .

_:s a iop:Entity, iop:AsymmetricSystem ;
    rdfs:label "custom system label" ;
    iop:hasNumerator ex:N ;
    iop:hasDenominator ex:D .

ex:N a iop:Entity ; rdfs:label "numer" .
ex:D a iop:Entity ; rdfs:label "denom" .
ex:Prop a iop:Property ; rdfs:label "p" .
`;
    const updated = await applyPreNanopubSettingsToTurtle( labelled, OPTIONS );
    assert.include( updated, 'rdfs:label "custom system label"' );
    assert.notInclude( updated, 'rdfs:label "numer denom"' );
  } );

  describe( 'creator ORCID supplied at publish time', () => {
    const { creatorOrcid, ... WITHOUT_ORCID } = OPTIONS;

    test( 'preparation without an ORCID adds no creator, attribution or orcid prefix', async () => {
      const updated = await applyPreNanopubSettingsToTurtle( NORMAL_TURTLE, WITHOUT_ORCID );

      assert.notInclude( updated, 'dct:creator' );
      assert.notInclude( updated, 'wasAttributedTo' );
      assert.notInclude( updated, 'orcid' );
      assert.include( updated, 'dct:conformsTo' );
      assert.include( updated, 'pav:createdWith' );
      assert.equal( await readCreatorOrcidFromTurtle( updated ), null );
    } );

    test( 'an ORCID already in the Turtle is read back, and validation accepts it without one typed', async () => {
      const prepared = await applyPreNanopubSettingsToTurtle( NORMAL_TURTLE, OPTIONS );

      assert.equal( await readCreatorOrcidFromTurtle( prepared ), 'https://orcid.org/0009-0006-1978-4302' );
      const { creatorOrcid: _ignored, ... settings } = OPTIONS;
      const result = await validatePreNanopubTurtle( prepared, settings );
      assert.equal( result.creatorOrcidUri, null );
    } );

    test( 'validation reports a missing creator unless the creator check is waived', async () => {
      const withoutOrcid = await applyPreNanopubSettingsToTurtle( NORMAL_TURTLE, WITHOUT_ORCID );

      await expect( validatePreNanopubTurtle( withoutOrcid, WITHOUT_ORCID ) )
        .rejects.toThrow( /dct:creator.*prov:wasAttributedTo/ );
      await expect( validatePreNanopubTurtle( withoutOrcid, { ... WITHOUT_ORCID, requireCreator: false } ) )
        .resolves.toBeTruthy();
    } );

    test( 'adding the creator touches only dct:creator and prov:wasAttributedTo', async () => {
      const prepared = await applyPreNanopubSettingsToTurtle( NORMAL_TURTLE, WITHOUT_ORCID );
      const updated = await applyCreatorOrcidToTurtle( prepared, OPTIONS );

      assert.include( updated, 'dct:creator orcid:0009-0006-1978-4302' );
      assert.include( updated, 'prov:wasAttributedTo orcid:0009-0006-1978-4302' );
      assert.equal( await readCreatorOrcidFromTurtle( updated ), 'https://orcid.org/0009-0006-1978-4302' );
      await validatePreNanopubTurtle( updated, OPTIONS );

      // Every other triple is identical: same identifier and timestamp, no re-minting.
      const triples = (text) => new Parser().parse( text )
        .filter( (quad) => ![ 'http://purl.org/dc/terms/creator', 'http://www.w3.org/ns/prov#wasAttributedTo' ]
          .includes( quad.predicate.value ) )
        .map( (quad) => `${quad.subject.value} ${quad.predicate.value} ${quad.object.value}`.replace( /b\d+_b(\d+)/g, '_:b$1' ) )
        .sort();
      assert.deepEqual( triples( updated ), triples( prepared ) );
    } );

    test( 'adding the creator from a Turtle that has dct:creator but no attribution repairs it', async () => {
      const prepared = await applyPreNanopubSettingsToTurtle( NORMAL_TURTLE, OPTIONS );
      const creatorOnly = prepared.replace( /\s*prov:wasAttributedTo\s+orcid:\S+\s*;?/, '' );
      assert.notInclude( creatorOnly, 'wasAttributedTo' );

      const orcid = await readCreatorOrcidFromTurtle( creatorOnly );
      const updated = await applyCreatorOrcidToTurtle( creatorOnly, { ... OPTIONS, creatorOrcid: orcid } );
      await validatePreNanopubTurtle( updated, OPTIONS );
    } );

    test( 'adding the creator replaces a different one rather than duplicating it', async () => {
      const prepared = await applyPreNanopubSettingsToTurtle( NORMAL_TURTLE, OPTIONS );
      const updated = await applyCreatorOrcidToTurtle( prepared, {
        ... OPTIONS,
        creatorOrcid: 'https://orcid.org/0000-0003-2195-3997',
      } );

      assert.notInclude( updated, '0009-0006-1978-4302' );
      assert.equal( [... updated.matchAll( /dct:creator\b/g )].length, 1 );
      assert.equal( await readCreatorOrcidFromTurtle( updated ), 'https://orcid.org/0000-0003-2195-3997' );
    } );

    test( 'adding the creator needs an ORCID and rejects an invalid one', async () => {
      await expect( applyCreatorOrcidToTurtle( NORMAL_TURTLE, WITHOUT_ORCID ) ).rejects.toThrow( /ORCID/ );
      await expect( applyCreatorOrcidToTurtle( NORMAL_TURTLE, { ... OPTIONS, creatorOrcid: 'nope' } ) )
        .rejects.toThrow( /valid ORCID/i );
    } );
  } );


} );
