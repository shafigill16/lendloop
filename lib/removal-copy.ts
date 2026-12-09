// What the question says when an owner is about to take a listing down. Taking it down also calls
// off the requests still waiting on it and tells each person who asked, so the words say how many
// are waiting, and read right for one and for several.
export function removalDescription(toolName: string, pending: number): string {
  const sentences = [`${toolName} will come down from the board.`];
  if (pending === 1) {
    sentences.push(
      "The request waiting on it will be called off, and the person who asked will be told.",
    );
  } else if (pending > 1) {
    sentences.push(
      `The ${pending} requests waiting on it will be called off, and the people who asked will be told.`,
    );
  }
  sentences.push("This can't be undone.");
  return sentences.join(" ");
}
