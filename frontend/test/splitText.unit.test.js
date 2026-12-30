import { assert, test } from 'vitest';

import splitText from '../src/lib/createLayout/splitText.js';

test( 'splits a description into lines of about the same length', () => {
  assert.deepEqual( splitText( 'from soil layer to the atmosphere above', 2 ), [ 'from soil layer to', 'the atmosphere above' ] );
  assert.deepEqual( splitText( 'Maximum air temperature at two metres above the ground', 3 ), [ 'Maximum air temperature', 'at two metres', 'above the ground' ] );
} );
