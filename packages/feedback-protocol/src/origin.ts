import type { AuthorKind, FeedbackDetail } from "./generated/index.js";

function annotationAuthor(detail: FeedbackDetail): string | null {
  const origin = detail.origin;
  if (origin?.kind !== "pdf_annotation") return null;
  const author = origin.author?.replace(/\s+/g, " ").trim().slice(0, 60);
  return author || null;
}

/**
 * Where an Incoming thread came from, as one plain sentence
 * ("From a PDF annotation by Ana, not yet used"); `null` for threads that are not Incoming.
 */
export function incomingNote(detail: FeedbackDetail): string | null {
  if (!detail.incoming) return null;
  if (detail.origin?.kind === "pdf_annotation") {
    const author = annotationAuthor(detail);
    return `From a PDF annotation${author ? ` by ${author}` : ""}, not yet used`;
  }
  return "Arrived with the repository, not yet used";
}

/** Short origin tag of a thread the user has used but did not type here ("from PDF"); otherwise `null`. */
export function originTag(detail: FeedbackDetail): string | null {
  if (detail.incoming) return null;
  switch (detail.origin?.kind) {
    case "pdf_annotation":
      return "from PDF";
    case "repository":
      return "from repository";
    default:
      return null;
  }
}

/**
 * Name shown for a comment's author. Until a thread is used, user comments are not
 * attributed to the user: they carry the annotation's author, or "Unverified".
 */
export function commentAuthorName(detail: FeedbackDetail, author: AuthorKind): string {
  if (author === "agent") return "Agent";
  if (!detail.incoming) return "You";
  if (detail.origin?.kind === "pdf_annotation") {
    return annotationAuthor(detail) ?? "PDF annotation";
  }
  return "Unverified";
}
