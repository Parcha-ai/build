/**
 * Inline browser annotations: a comment pinned to an element in the browser
 * inspector. Each one travels as a dom_element attachment (so every harness
 * gets it as a <selected-element> block) with the comment at the top of its
 * content and in metadata.annotation for the composer chip.
 */
export interface BrowserAnnotationInput {
  comment: string;
  pageUrl: string;
  outerHTML?: string;
  textContent?: string;
  pin?: number;
}

export function formatAnnotationContext(input: BrowserAnnotationInput): string {
  const comment = input.comment.trim();
  const text = (input.textContent || '').replace(/\s+/g, ' ').trim();
  return [
    comment ? `Annotation${input.pin ? ` #${input.pin}` : ''}: ${comment}` : null,
    `[Page: ${input.pageUrl}]`,
    text ? `Element text: "${text.length > 160 ? `${text.slice(0, 160)}…` : text}"` : null,
    '',
    input.outerHTML || '',
  ].filter((line) => line !== null).join('\n');
}

export function annotationOf(attachment: { type: string; metadata?: Record<string, unknown> }): string | null {
  if (attachment.type !== 'dom_element') return null;
  const value = attachment.metadata?.annotation;
  return typeof value === 'string' ? value : null;
}

export function annotationChipLabel(count: number): string {
  return `${count} annotation${count === 1 ? '' : 's'}`;
}
