export interface CommentedSourceState {
  readonly text: string;
  readonly done: boolean;
  readonly src: string;
}

/**
 * What the commented view shows next, or null to keep what it shows. A download only appends
 * lines; another revision can change any line, so it waits for its full text, whose commented
 * lines are then compared once. An open draft keeps the text it was written against. Completion
 * and the revision are not text, so they follow even when the text stays the same.
 */
export function nextCommentedSource(
  shown: CommentedSourceState,
  incoming: CommentedSourceState,
  draftOpen: boolean,
): { readonly source: CommentedSourceState; readonly compareLines: boolean } | null {
  const revised = shown.src !== incoming.src;
  if (shown.text === incoming.text) {
    return shown.done !== incoming.done || revised
      ? { source: incoming, compareLines: false }
      : null;
  }
  if (draftOpen || (revised && !incoming.done)) return null;
  return { source: incoming, compareLines: revised };
}
