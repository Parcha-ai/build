import assert from 'node:assert/strict';
import { annotationChipLabel, annotationOf, formatAnnotationContext } from '../src/shared/utils/browser-annotations';

const ctx = formatAnnotationContext({ comment: '  change this ', pageUrl: 'https://github.com/x/pull/3645', outerHTML: '<a>Conversation</a>', textContent: ' Conversation\n 6 ', pin: 2 });
assert.ok(ctx.startsWith('Annotation #2: change this\n[Page: https://github.com/x/pull/3645]'), 'comment leads, then the page');
assert.ok(ctx.includes('Element text: "Conversation 6"') && ctx.endsWith('<a>Conversation</a>'));
const bare = formatAnnotationContext({ comment: '', pageUrl: 'http://localhost:3000' });
assert.ok(!bare.includes('Annotation') && bare.startsWith('[Page: http://localhost:3000]'), 'no comment line when empty');
assert.equal(annotationOf({ type: 'dom_element', metadata: { annotation: 'x' } }), 'x');
assert.equal(annotationOf({ type: 'dom_element' }), null);
assert.equal(annotationOf({ type: 'image', metadata: { annotation: 'x' } }), null);
assert.equal(annotationChipLabel(1), '1 annotation');
assert.equal(annotationChipLabel(3), '3 annotations');
console.log('browser annotations: 8 checks pass');
