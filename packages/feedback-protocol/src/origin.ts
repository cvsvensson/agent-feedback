import type { CommentMessage, FeedbackDetail } from "./generated/index.js";

function annotationAuthor(detail: FeedbackDetail): string | null {
  const origin = detail.item.origin;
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
  if (!detail.item.incoming) return null;
  const file = targetFileName(detail);
  const author = annotationAuthor(detail);
  return `Annotation found in ${file ?? "the PDF"}${author ? ` by ${author}` : ""}. Keep it as a comment?`;
}

/** Short origin tag of a kept thread the user did not type here ("from PDF"); otherwise `null`. */
export function originTag(detail: FeedbackDetail): string | null {
  if (detail.item.incoming) return null;
  return detail.item.origin?.kind === "pdf_annotation" ? "from PDF" : null;
}

/**
 * Name shown for a comment's author. Imported annotation text, and any user comment on an
 * Incoming thread, carries the annotation's author or "PDF annotation", never the user.
 */
export function commentAuthorName(detail: FeedbackDetail, comment: CommentMessage): string {
  if (comment.author === "agent") return "Agent";
  if (!comment.imported && !detail.item.incoming) return "You";
  return annotationAuthor(detail) ?? "PDF annotation";
}
