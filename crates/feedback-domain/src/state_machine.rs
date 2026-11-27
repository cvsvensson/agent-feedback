use std::collections::BTreeSet;

use chrono::{DateTime, Utc};

use crate::anchor::{ArtifactAnchor, SourceHint};
use crate::error::DomainError;
use crate::item::{
    AddressedInfo, Author, FeedbackItem, FeedbackStatus, MessageKind, ResolutionDisposition,
    ResolvedInfo, Severity, ThreadMessage, CURRENT_SCHEMA_VERSION,
};
use crate::primitives::{MessageId, SafeRelativePath, Sha256Hex, ThreadId};

/// Policy flags governing state transitions (`DESIGN.md §3.4`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct StateMachineConfig {
    /// When `false` (default), agents are rejected with `UnauthorizedActor` on `Resolve`.
    pub allow_agent_resolve: bool,
}

/// Pure domain input for creating a new feedback thread.
#[derive(Debug, Clone, PartialEq)]
pub struct CreateFeedbackInput {
    pub id: Option<ThreadId>,
    pub message_id: Option<MessageId>,
    pub author: Author,
    pub body: String,
    pub severity: Option<Severity>,
    pub tags: BTreeSet<String>,
    pub anchor: ArtifactAnchor,
    pub source_hints: Vec<SourceHint>,
    pub initial_status: Option<FeedbackStatus>,
}

/// State-machine commands operating on an existing `FeedbackItem`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FeedbackCommand {
    Reply {
        message_id: Option<MessageId>,
        author: Author,
        body: String,
    },
    RequestClarification {
        message_id: Option<MessageId>,
        author: Author,
        question: String,
    },
    Address {
        message_id: Option<MessageId>,
        author: Author,
        summary: String,
        commit_oid: Option<String>,
        artifact_sha256: Option<Sha256Hex>,
        files_touched: Vec<SafeRelativePath>,
    },
    Resolve {
        message_id: Option<MessageId>,
        author: Author,
        disposition: ResolutionDisposition,
        note: Option<String>,
    },
    Reopen {
        message_id: Option<MessageId>,
        author: Author,
        reason: Option<String>,
    },
}

impl FeedbackCommand {
    pub const fn action_name(&self) -> &'static str {
        match self {
            Self::Reply { .. } => "reply",
            Self::RequestClarification { .. } => "request_clarification",
            Self::Address { .. } => "address",
            Self::Resolve { .. } => "resolve",
            Self::Reopen { .. } => "reopen",
        }
    }

    pub fn author(&self) -> &Author {
        match self {
            Self::Reply { author, .. }
            | Self::RequestClarification { author, .. }
            | Self::Address { author, .. }
            | Self::Resolve { author, .. }
            | Self::Reopen { author, .. } => author,
        }
    }
}

impl FeedbackItem {
    /// Creates a validated new feedback thread per `DESIGN.md §3.4`.
    pub fn create(input: CreateFeedbackInput, now: DateTime<Utc>) -> Result<Self, DomainError> {
        input.author.validate()?;
        input.anchor.validate()?;
        for hint in &input.source_hints {
            hint.validate()?;
        }
        if input.body.trim().is_empty() {
            return Err(DomainError::validation_field(
                "body",
                "initial feedback comment body must not be empty",
            ));
        }

        let status = match (&input.author, input.initial_status) {
            (Author::Human { .. }, None) => FeedbackStatus::Open,
            (Author::Human { .. }, Some(FeedbackStatus::Open)) => FeedbackStatus::Open,
            (Author::Human { .. }, Some(other)) => {
                return Err(DomainError::InvalidStateTransition {
                    from: FeedbackStatus::Open,
                    action: "create".to_string(),
                    actor: input.author.actor_label(),
                    reason: format!(
                        "human threads must start in `open`, cannot start in `{other:?}`"
                    ),
                });
            }
            (Author::Agent { .. }, None) => FeedbackStatus::NeedsClarification,
            (
                Author::Agent { .. },
                Some(s @ (FeedbackStatus::NeedsClarification | FeedbackStatus::Open)),
            ) => s,
            (Author::Agent { .. }, Some(other)) => {
                return Err(DomainError::InvalidStateTransition {
                    from: FeedbackStatus::NeedsClarification,
                    action: "create".to_string(),
                    actor: input.author.actor_label(),
                    reason: format!(
                        "agent threads must start in `needs_clarification` or `open`, cannot start in `{other:?}`"
                    ),
                });
            }
        };

        let thread_id = input.id.unwrap_or_default();
        let msg_id = input.message_id.unwrap_or_default();
        let initial_message = ThreadMessage {
            id: msg_id,
            author: input.author.clone(),
            created_at: now,
            kind: MessageKind::Comment { body: input.body },
        };

        let item = Self {
            schema_version: CURRENT_SCHEMA_VERSION,
            id: thread_id,
            status,
            severity: input.severity,
            tags: input.tags,
            anchor: input.anchor,
            source_hints: input.source_hints,
            created_by: input.author,
            created_at: now,
            updated_at: now,
            addressed: None,
            resolved: None,
            deleted_at: None,
            messages: vec![initial_message],
        };
        item.validate()?;
        Ok(item)
    }

    /// Applies a transition command to this thread under `StateMachineConfig`, enforcing
    /// every rule of the two-step verification state machine (`DESIGN.md §3.4`).
    pub fn apply(
        &mut self,
        command: FeedbackCommand,
        now: DateTime<Utc>,
        config: StateMachineConfig,
    ) -> Result<(), DomainError> {
        if self.deleted_at.is_some() {
            return Err(DomainError::NotFound {
                entity: "thread".to_string(),
                id: self.id.to_string(),
            });
        }

        let action = command.action_name();
        let actor = command.author().clone();
        actor.validate()?;

        if let Some(last) = self.messages.last() {
            if now < last.created_at {
                return Err(DomainError::validation_field(
                    "created_at",
                    "transition timestamp must not precede last message timestamp",
                ));
            }
        }

        // Global guard 1: Agents cannot resolve unless `allow_agent_resolve` is explicitly enabled.
        if matches!(command, FeedbackCommand::Resolve { .. })
            && actor.is_agent()
            && !config.allow_agent_resolve
        {
            return Err(DomainError::UnauthorizedActor {
                action: action.to_string(),
                actor: actor.actor_label(),
                reason: "agents cannot resolve feedback unless --allow-agent-resolve is enabled"
                    .to_string(),
            });
        }

        // Global guard 2: Agents cannot mutate or resurrect a `Resolved` thread.
        if self.status == FeedbackStatus::Resolved && actor.is_agent() {
            return Err(DomainError::InvalidStateTransition {
                from: self.status,
                action: action.to_string(),
                actor: actor.actor_label(),
                reason: "agents cannot mutate or resurrect resolved threads".to_string(),
            });
        }

        let next = self.compute_next_state(&command, now)?;
        self.status = next.status;
        self.addressed = next.addressed;
        self.resolved = next.resolved;
        self.updated_at = now;
        self.messages.push(next.message);

        self.validate()?;
        Ok(())
    }

    /// Marks the thread as soft-deleted (`deleted_at = Some(now)`) so offline imports do not resurrect it.
    pub fn soft_delete(&mut self, now: DateTime<Utc>) -> Result<(), DomainError> {
        if self.deleted_at.is_some() {
            return Err(DomainError::NotFound {
                entity: "thread".to_string(),
                id: self.id.to_string(),
            });
        }
        if now < self.updated_at {
            return Err(DomainError::validation_field(
                "deleted_at",
                "deletion timestamp must not precede updated_at",
            ));
        }
        self.deleted_at = Some(now);
        self.updated_at = now;
        Ok(())
    }

    fn compute_next_state(
        &self,
        command: &FeedbackCommand,
        now: DateTime<Utc>,
    ) -> Result<TransitionOutput, DomainError> {
        let action = command.action_name().to_string();
        let actor_label = command.author().actor_label();

        match (self.status, command) {
            // ---------------- Open ----------------
            (
                FeedbackStatus::Open,
                FeedbackCommand::Reply {
                    message_id,
                    author,
                    body,
                },
            ) => {
                let kind = MessageKind::Comment { body: body.clone() };
                kind.validate()?;
                Ok(TransitionOutput {
                    status: FeedbackStatus::Open,
                    addressed: None,
                    resolved: None,
                    message: ThreadMessage {
                        id: message_id.unwrap_or_default(),
                        author: author.clone(),
                        created_at: now,
                        kind,
                    },
                })
            }
            (
                FeedbackStatus::Open,
                FeedbackCommand::RequestClarification {
                    message_id,
                    author,
                    question,
                },
            ) => {
                if !author.is_agent() {
                    return Err(DomainError::InvalidStateTransition {
                        from: self.status,
                        action,
                        actor: actor_label,
                        reason: "only agents transition an open thread to needs_clarification"
                            .to_string(),
                    });
                }
                let kind = MessageKind::ClarificationRequested {
                    question: question.clone(),
                };
                kind.validate()?;
                Ok(TransitionOutput {
                    status: FeedbackStatus::NeedsClarification,
                    addressed: None,
                    resolved: None,
                    message: ThreadMessage {
                        id: message_id.unwrap_or_default(),
                        author: author.clone(),
                        created_at: now,
                        kind,
                    },
                })
            }
            (
                FeedbackStatus::Open
                | FeedbackStatus::NeedsClarification
                | FeedbackStatus::Addressed,
                FeedbackCommand::Address {
                    message_id,
                    author,
                    summary,
                    commit_oid,
                    artifact_sha256,
                    files_touched,
                },
            ) => {
                let info = AddressedInfo {
                    summary: summary.clone(),
                    commit_oid: commit_oid.clone(),
                    artifact_sha256: artifact_sha256.clone(),
                    files_touched: files_touched.clone(),
                    addressed_by: author.clone(),
                    addressed_at: now,
                };
                info.validate()?;
                Ok(TransitionOutput {
                    status: FeedbackStatus::Addressed,
                    addressed: Some(info.clone()),
                    resolved: None,
                    message: ThreadMessage {
                        id: message_id.unwrap_or_default(),
                        author: author.clone(),
                        created_at: now,
                        kind: MessageKind::Addressed { info },
                    },
                })
            }
            (
                FeedbackStatus::Open
                | FeedbackStatus::NeedsClarification
                | FeedbackStatus::Addressed,
                FeedbackCommand::Resolve {
                    message_id,
                    author,
                    disposition,
                    note,
                },
            ) => {
                let info = ResolvedInfo {
                    disposition: *disposition,
                    note: note.clone(),
                    resolved_by: author.clone(),
                    resolved_at: now,
                };
                info.validate()?;
                Ok(TransitionOutput {
                    status: FeedbackStatus::Resolved,
                    addressed: None,
                    resolved: Some(info.clone()),
                    message: ThreadMessage {
                        id: message_id.unwrap_or_default(),
                        author: author.clone(),
                        created_at: now,
                        kind: MessageKind::Resolved { info },
                    },
                })
            }
            (FeedbackStatus::Open, FeedbackCommand::Reopen { .. }) => {
                Err(DomainError::InvalidStateTransition {
                    from: self.status,
                    action,
                    actor: actor_label,
                    reason: "thread is already open".to_string(),
                })
            }

            // ---------------- NeedsClarification ----------------
            (
                FeedbackStatus::NeedsClarification,
                FeedbackCommand::Reply {
                    message_id,
                    author,
                    body,
                },
            ) => {
                let kind = MessageKind::Comment { body: body.clone() };
                kind.validate()?;
                let next_status = if author.is_human() {
                    // Human answered clarification question -> automatically re-enters Open queue.
                    FeedbackStatus::Open
                } else {
                    FeedbackStatus::NeedsClarification
                };
                Ok(TransitionOutput {
                    status: next_status,
                    addressed: None,
                    resolved: None,
                    message: ThreadMessage {
                        id: message_id.unwrap_or_default(),
                        author: author.clone(),
                        created_at: now,
                        kind,
                    },
                })
            }
            (
                FeedbackStatus::NeedsClarification,
                FeedbackCommand::RequestClarification {
                    message_id,
                    author,
                    question,
                },
            ) => {
                if !author.is_agent() {
                    return Err(DomainError::InvalidStateTransition {
                        from: self.status,
                        action,
                        actor: actor_label,
                        reason: "only agents can request clarification".to_string(),
                    });
                }
                let kind = MessageKind::ClarificationRequested {
                    question: question.clone(),
                };
                kind.validate()?;
                Ok(TransitionOutput {
                    status: FeedbackStatus::NeedsClarification,
                    addressed: None,
                    resolved: None,
                    message: ThreadMessage {
                        id: message_id.unwrap_or_default(),
                        author: author.clone(),
                        created_at: now,
                        kind,
                    },
                })
            }
            (
                FeedbackStatus::NeedsClarification,
                FeedbackCommand::Reopen {
                    message_id,
                    author,
                    reason,
                },
            ) => Ok(TransitionOutput {
                status: FeedbackStatus::Open,
                addressed: None,
                resolved: None,
                message: ThreadMessage {
                    id: message_id.unwrap_or_default(),
                    author: author.clone(),
                    created_at: now,
                    kind: MessageKind::Reopened {
                        reason: reason.clone(),
                    },
                },
            }),

            // ---------------- Addressed ----------------
            (
                FeedbackStatus::Addressed,
                FeedbackCommand::Reply {
                    message_id,
                    author,
                    body,
                },
            ) => {
                let kind = MessageKind::Comment { body: body.clone() };
                kind.validate()?;
                if author.is_human() {
                    // Fix rejected or incomplete -> clears `addressed` and returns to `Open`.
                    Ok(TransitionOutput {
                        status: FeedbackStatus::Open,
                        addressed: None,
                        resolved: None,
                        message: ThreadMessage {
                            id: message_id.unwrap_or_default(),
                            author: author.clone(),
                            created_at: now,
                            kind,
                        },
                    })
                } else {
                    Ok(TransitionOutput {
                        status: FeedbackStatus::Addressed,
                        addressed: self.addressed.clone(),
                        resolved: None,
                        message: ThreadMessage {
                            id: message_id.unwrap_or_default(),
                            author: author.clone(),
                            created_at: now,
                            kind,
                        },
                    })
                }
            }
            (
                FeedbackStatus::Addressed,
                FeedbackCommand::RequestClarification {
                    message_id,
                    author,
                    question,
                },
            ) => {
                if !author.is_agent() {
                    return Err(DomainError::InvalidStateTransition {
                        from: self.status,
                        action,
                        actor: actor_label,
                        reason: "only agents can request clarification".to_string(),
                    });
                }
                let kind = MessageKind::ClarificationRequested {
                    question: question.clone(),
                };
                kind.validate()?;
                Ok(TransitionOutput {
                    status: FeedbackStatus::NeedsClarification,
                    addressed: None,
                    resolved: None,
                    message: ThreadMessage {
                        id: message_id.unwrap_or_default(),
                        author: author.clone(),
                        created_at: now,
                        kind,
                    },
                })
            }
            (
                FeedbackStatus::Addressed,
                FeedbackCommand::Reopen {
                    message_id,
                    author,
                    reason,
                },
            ) => Ok(TransitionOutput {
                status: FeedbackStatus::Open,
                addressed: None,
                resolved: None,
                message: ThreadMessage {
                    id: message_id.unwrap_or_default(),
                    author: author.clone(),
                    created_at: now,
                    kind: MessageKind::Reopened {
                        reason: reason.clone(),
                    },
                },
            }),

            // ---------------- Resolved (Human only; Agent already rejected above) ----------------
            (
                FeedbackStatus::Resolved,
                FeedbackCommand::Reply {
                    message_id,
                    author,
                    body,
                },
            ) => {
                let kind = MessageKind::Comment { body: body.clone() };
                kind.validate()?;
                Ok(TransitionOutput {
                    status: FeedbackStatus::Open,
                    addressed: None,
                    resolved: None,
                    message: ThreadMessage {
                        id: message_id.unwrap_or_default(),
                        author: author.clone(),
                        created_at: now,
                        kind,
                    },
                })
            }
            (
                FeedbackStatus::Resolved,
                FeedbackCommand::Reopen {
                    message_id,
                    author,
                    reason,
                },
            ) => Ok(TransitionOutput {
                status: FeedbackStatus::Open,
                addressed: None,
                resolved: None,
                message: ThreadMessage {
                    id: message_id.unwrap_or_default(),
                    author: author.clone(),
                    created_at: now,
                    kind: MessageKind::Reopened {
                        reason: reason.clone(),
                    },
                },
            }),
            (
                FeedbackStatus::Resolved,
                FeedbackCommand::Resolve { .. }
                | FeedbackCommand::Address { .. }
                | FeedbackCommand::RequestClarification { .. },
            ) => Err(DomainError::InvalidStateTransition {
                from: self.status,
                action,
                actor: actor_label,
                reason: "resolved thread must be reopened before further transitions".to_string(),
            }),
        }
    }
}

struct TransitionOutput {
    status: FeedbackStatus,
    addressed: Option<AddressedInfo>,
    resolved: Option<ResolvedInfo>,
    message: ThreadMessage,
}
