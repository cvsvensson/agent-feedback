import type { AuthorKind, FeedbackDetail } from "./generated/index.js";

function annotationAuthor(detail: FeedbackDetail): string | null {
  const origin = detail.origin;
  if (origin?.kind !== "pdf_annotation") return null;
  const author = origin.author?.replace(/\s+/g, " ").trim().slice(0, 60);
  return author || null;
}

function targetFileName(detail: FeedbackDetail): string | null {
  const target = detail.item.anchor.target;
  if (target.kind !== "workspace_file") return null;
  return target.path.split("/").pop() || null;
}

/**
 * What an Incoming thread is and the question it puts to the user, as one plain sentence
 * ("Annotation found in paper.pdf by Ana. Keep it as a comment?"); `null` for threads that
 * are not Incoming.
 */
export function incomingNote(detail: FeedbackDetail): string | null {
  if (!detail.incoming) return null;
  if (detail.origin?.kind === "pdf_annotation") {
    const file = targetFileName(detail);
    const author = annotationAuthor(detail);
    return `Annotation found in ${file ?? "the PDF"}${author ? ` by ${author}` : ""}. Keep it as a comment?`;
  }
  return "This comment was found in the project's files, not written on this computer. Keep it?";
}

/** Short origin tag of a kept thread the user did not type here ("from PDF"); otherwise `null`. */
export function originTag(detail: FeedbackDetail): string | null {
  if (detail.incoming) return null;
  switch (detail.origin?.kind) {
    case "pdf_annotation":
      return "from PDF";
    case "repository":
      return "from project files";
    default:
      return null;
  }
}

/**
 * Name shown for a comment's author. Until a thread is kept, user comments are not
 * attributed to the user: they carry the annotation's author, or "Unknown author".
 */
export function commentAuthorName(detail: FeedbackDetail, author: AuthorKind): string {
  if (author === "agent") return "Agent";
  if (!detail.incoming) return "You";
  if (detail.origin?.kind === "pdf_annotation") {
    return annotationAuthor(detail) ?? "PDF annotation";
  }
  return "Unknown author";
}
