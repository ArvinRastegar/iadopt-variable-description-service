import N3 from 'n3';

/**
 * @typedef  {Object} ParseResponse
 * @property {N3.Store}                 store     store holding graph data
 * @property {Object.<string, string>}  prefixes  map of prefixes
 */


/**
 * parse a given RDF-string into a graph store using N3 parser
 * (Turtle, TriG, N-Triples, N-Quads, RDF* and Notation3)
 * @param   {String}              content  RDF-compliant data
 * @returns {Promise.<ParseResponse>}      parsed data
 */
export function parseRDF( content ) {
  return new Promise( (resolve, reject) => {
    const parser = new N3.Parser();
    const store = new N3.Store();
    parser.parse( content,
                  (error, quad, prefixes) => {

                    // errors
                    if( error ) {
                      reject( error );
                    }

                    // content
                    if (quad) {
                      // remove subgraphs as they confuse queries later on
                      store.add( N3.DataFactory.quad(
                        quad.subject,
                        quad.predicate,
                        quad.object,
                        N3.DataFactory.defaultGraph()
                      ) );
                    } else {
                      resolve({ store, prefixes });
                    }

                  });
  });
}
