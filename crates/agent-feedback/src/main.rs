//! Unified CLI entrypoint for `agent-feedback` (`DESIGN.md §7.2`).

mod cli;
mod error;
mod output;
mod skill;
mod workspace;

use std::collections::BTreeSet;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::process::ExitCode;
use std::sync::Arc;

use clap::Parser;
use feedback_app::{classify_workspace_media_type, url_encode, AppError, FeedbackService, ServiceConfig};
use feedback_domain::{
    AddressFeedbackRequest, AnchorSelector, ArtifactAnchor, ArtifactTarget, BulkResolveRequest,
    CreateFeedbackRequest, DeleteFeedbackRequest, DomainError, FeedbackStatus, ListFeedbackQuery,
    ReopenFeedbackRequest, ReplyFeedbackRequest, ResolveFeedbackRequest, Sha256Hex, TextQuote,
};
use feedback_server::{FeedbackServer, ServerConfig};
use tracing::warn;
use tracing_subscriber::EnvFilter;

use crate::cli::{
    AddressArgs, BulkResolveArgs, Cli, CliActor, Command, CreateArgs, DeleteArgs, GetArgs,
    ListArgs, OpenArgs, RefreshArgs, ReopenArgs, ReplyArgs, ResolveArgs, ServeArgs,
};
use crate::error::{print_error, print_usage_error, CliError};
use crate::output::ServerStartInfo;
use crate::workspace::{
    build_agent_author, build_human_author, discover_workspace_root, find_ancestor_workspace,
    normalize_filter_path, normalize_target_path, parse_line_span,
};

fn main() -> ExitCode {
    let json_flag_present = std::env::args_os().any(|arg| arg == "--json");

    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(err) => {
            if !err.use_stderr() {
                let _ = err.print();
                return ExitCode::SUCCESS;
            }
            if json_flag_present {
                print_usage_error(&err.to_string(), true);
            } else {
                let _ = err.print();
            }
            return ExitCode::from(2);
        }
    };

    init_tracing(cli.quiet);

    let json = cli.json;
    let quiet = cli.quiet;
    match run(cli, json, quiet) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            let code = err.exit_code();
            print_error(&err, json);
            ExitCode::from(code)
        }
    }
}

fn init_tracing(quiet: bool) {
    let default_level = if quiet { "error" } else { "warn" };
    let filter =
        EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(default_level));

    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .without_time()
        .try_init();
}

fn run(cli: Cli, json: bool, quiet: bool) -> Result<(), CliError> {
    match cli.command {
        Command::Mcp(args) => skill::run_mcp(&args),
        Command::InitSkill(args) => skill::run_init_skill(&args),
        Command::Export(args) => skill::run_export(&args),
        Command::Import(args) => skill::run_import(&args),
        Command::Gc => skill::run_gc(),
        Command::Open(args) => run_open(cli.workspace.as_deref(), args, json, quiet),
        Command::Serve(args) => {
            if args.stdio_rpc {
                return Err(CliError::unsupported_command(
                    "serve --stdio-rpc",
                    "Milestone 3 / Task 3C",
                ));
            }
            let service = open_service(cli.workspace.as_deref(), args.allow_agent_resolve)?;
            run_serve(service, args, json, quiet)
        }
        Command::List(args) => {
            let service = open_service(cli.workspace.as_deref(), false)?;
            run_list(&service, args, json)
        }
        Command::Get(args) => {
            let service = open_service(cli.workspace.as_deref(), false)?;
            run_get(&service, args, json)
        }
        Command::Create(args) => {
            let service = open_service(cli.workspace.as_deref(), false)?;
            run_create(&service, args, json, quiet)
        }
        Command::Reply(args) => {
            let service = open_service(cli.workspace.as_deref(), false)?;
            run_reply(&service, args, json, quiet)
        }
        Command::Address(args) => {
            let service = open_service(cli.workspace.as_deref(), false)?;
            run_address(&service, args, json, quiet)
        }
        Command::Resolve(args) => {
            let service = open_service(cli.workspace.as_deref(), args.allow_agent_resolve)?;
            run_resolve(&service, args, json, quiet)
        }
        Command::BulkResolve(args) => {
            let service = open_service(cli.workspace.as_deref(), false)?;
            run_bulk_resolve(&service, args, json, quiet)
        }
        Command::Reopen(args) => {
            let service = open_service(cli.workspace.as_deref(), false)?;
            run_reopen(&service, args, json, quiet)
        }
        Command::Delete(args) => {
            let service = open_service(cli.workspace.as_deref(), false)?;
            run_delete(&service, args, json, quiet)
        }
        Command::Refresh(args) => {
            let service = open_service(cli.workspace.as_deref(), false)?;
            run_refresh(&service, args, json, quiet)
        }
        Command::Init(args) => {
            let service = open_service(cli.workspace.as_deref(), false)?;
            let report = service.init_workspace(args.private)?;
            output::print_init(&report, json, quiet)
        }
        Command::Doctor => {
            let service = open_service(cli.workspace.as_deref(), false)?;
            let report = service.doctor()?;
            output::print_doctor(&report, json)
        }
    }
}

fn open_service(
    explicit_workspace: Option<&std::path::Path>,
    allow_agent_resolve: bool,
) -> Result<FeedbackService, CliError> {
    let root = discover_workspace_root(explicit_workspace)?;
    let mut cfg = ServiceConfig::new(root);
    cfg.allow_agent_resolve = allow_agent_resolve;
    Ok(FeedbackService::open(cfg)?)
}

fn run_open(
    explicit_workspace: Option<&std::path::Path>,
    args: OpenArgs,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    let (service, effective_target) = if explicit_workspace.is_none() {
        let cwd = std::env::current_dir().map_err(|err| {
            CliError::io(format!("failed to determine current working directory: {err}"))
        })?;
        let cwd_workspace = find_ancestor_workspace(&cwd);
        if cwd_workspace.is_none() {
            if let Some(dir) = args
                .target
                .as_deref()
                .map(str::trim)
                .map(std::path::Path::new)
                .filter(|p| p.is_dir())
            {
                (open_service(Some(dir), false)?, None)
            } else {
                (open_service(None, false)?, args.target)
            }
        } else {
            (open_service(None, false)?, args.target)
        }
    } else {
        (open_service(explicit_workspace, false)?, args.target)
    };

    let normalized_target = match effective_target.as_deref() {
        Some(raw) => normalize_target_path(&service, raw, true)?,
        None => None,
    };

    let config = ServerConfig {
        bind_addr: SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), args.port),
        session_token: None,
        initial_target: normalized_target.as_ref().map(|p| p.as_str().to_string()),
        dev_ui_dir: None,
        enable_watcher: true,
    };

    run_http_server(service, config, !args.no_browser, json, quiet)
}

fn run_serve(
    service: FeedbackService,
    args: ServeArgs,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    let bind_addr: SocketAddr = args.http.parse().map_err(|err| {
        CliError::usage(format!("invalid --http socket address `{}`: {err}", args.http))
    })?;
    if !bind_addr.ip().is_loopback() {
        return Err(CliError::usage(format!(
            "refusing non-loopback bind address `{bind_addr}`; loopback (127.0.0.1 / ::1) is required"
        )));
    }

    let session_token = match args.token {
        Some(tok) => {
            let trimmed = tok.trim();
            if trimmed.is_empty() {
                return Err(CliError::usage("--token must not be empty"));
            }
            Some(trimmed.to_string())
        }
        None => None,
    };

    let config = ServerConfig {
        bind_addr,
        session_token,
        initial_target: None,
        dev_ui_dir: None,
        enable_watcher: true,
    };

    run_http_server(service, config, false, json, quiet)
}

fn run_http_server(
    service: FeedbackService,
    config: ServerConfig,
    launch_browser: bool,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|err| CliError::io(format!("failed to start async runtime: {err}")))?;

    rt.block_on(async move {
        let svc = Arc::new(service);
        let initial_target = config.initial_target.clone();
        let running = FeedbackServer::start(Arc::clone(&svc), config).await?;

        let mut studio_url = running.studio_url();
        if let Some(ref target) = initial_target {
            studio_url.push_str("&target=");
            studio_url.push_str(&url_encode(target));
        }
        let base_url = running.base_url();
        let ws_url = running.ws_url();

        output::print_server_start(
            &ServerStartInfo {
                url: &studio_url,
                base_url: &base_url,
                ws_url: &ws_url,
                session_token: running.session_token(),
                workspace_root: svc.workspace_root(),
                initial_target: initial_target.as_deref(),
            },
            json,
            quiet,
        )?;

        if launch_browser {
            if let Err(err) = open::that(&studio_url) {
                warn!("failed to launch browser automatically: {err}");
            }
        }

        if let Err(err) = tokio::signal::ctrl_c().await {
            warn!("failed listening for Ctrl+C: {err}");
        }
        running.shutdown().await;
        Ok(())
    })
}

fn run_list(service: &FeedbackService, args: ListArgs, json: bool) -> Result<(), CliError> {
    let status = if args.status.is_empty() {
        None
    } else {
        Some(args.status.into_iter().map(FeedbackStatus::from).collect())
    };
    let path = args
        .path
        .as_deref()
        .map(normalize_filter_path)
        .transpose()?;

    let query = ListFeedbackQuery {
        status,
        path,
        kind: args.kind.map(Into::into),
        severity: args.severity.map(Into::into),
        tag: args.tag,
        search: args.search,
        limit: args.limit,
        offset: args.offset,
    };

    let resp = service.list_feedback(&query)?;
    output::print_list(&resp, json)
}

fn run_get(service: &FeedbackService, args: GetArgs, json: bool) -> Result<(), CliError> {
    let detail = service.get_feedback(&args.id)?;
    output::print_detail(&detail, args.embed_images, json)
}

fn run_create(
    service: &FeedbackService,
    args: CreateArgs,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    let rel = normalize_target_path(service, &args.file, false)?
        .ok_or_else(|| CliError::usage("expected a workspace file path"))?;
    let abs = service.resolve_jailed_path(&rel)?;
    if !abs.exists() {
        return Err(AppError::not_found("workspace file", rel.as_str()).into());
    }
    if !abs.is_file() {
        return Err(CliError::usage(format!(
            "`{}` is not a regular file",
            rel.as_str()
        )));
    }

    let media_type = classify_workspace_media_type(&rel, &abs)?.ok_or_else(|| {
        DomainError::validation_field(
            "file",
            format!("unsupported binary workspace artifact `{rel}`"),
        )
    })?;

    let selector = match args.lines.as_deref() {
        Some(raw_lines) => {
            let span = parse_line_span(raw_lines)?;
            AnchorSelector::TextRange {
                lines: span,
                quote: TextQuote {
                    exact: String::new(),
                    prefix: String::new(),
                    suffix: String::new(),
                },
                heading_or_symbol_path: Vec::new(),
            }
        }
        None => AnchorSelector::WholeArtifact,
    };

    let author = match args.r#as.unwrap_or(CliActor::Human) {
        CliActor::Human => build_human_author(args.author_name)?,
        CliActor::Agent => build_agent_author(args.author_name)?,
    };

    let tags: BTreeSet<String> = args
        .tag
        .into_iter()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect();

    let req = CreateFeedbackRequest {
        anchor: ArtifactAnchor {
            target: ArtifactTarget::WorkspaceFile {
                path: rel,
                media_type,
                sha256: None,
                git_head_oid: None,
            },
            selector,
        },
        body: args.message,
        author,
        severity: args.severity.map(Into::into),
        tags,
        initial_status: args.initial_status.map(Into::into),
        source_hints: Vec::new(),
    };

    let detail = service.create_feedback(req)?;
    output::print_mutation_detail("Created", &detail, json, quiet)
}

fn run_reply(
    service: &FeedbackService,
    args: ReplyArgs,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    let actor_kind = args.r#as.unwrap_or(if args.needs_clarification {
        CliActor::Agent
    } else {
        CliActor::Human
    });
    let author = match actor_kind {
        CliActor::Human => build_human_author(args.author_name)?,
        CliActor::Agent => build_agent_author(args.author_name)?,
    };

    let req = ReplyFeedbackRequest {
        body: args.message,
        author,
        needs_clarification: args.needs_clarification,
        expected_etag: parse_optional_etag(args.expected_etag.as_deref())?,
    };

    let detail = service.reply_feedback(&args.id, req)?;
    output::print_mutation_detail("Updated", &detail, json, quiet)
}

fn run_address(
    service: &FeedbackService,
    args: AddressArgs,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    let files_touched = args
        .file_touched
        .iter()
        .map(|raw| {
            normalize_target_path(service, raw, false)?.ok_or_else(|| {
                CliError::usage(format!("invalid --file-touched path `{raw}`"))
            })
        })
        .collect::<Result<Vec<_>, _>>()?;

    let req = AddressFeedbackRequest {
        summary: args.summary,
        author: build_agent_author(args.agent_name)?,
        commit_oid: args.commit,
        artifact_sha256: None,
        files_touched,
        expected_etag: parse_optional_etag(args.expected_etag.as_deref())?,
    };

    let detail = service.address_feedback(&args.id, req)?;
    output::print_mutation_detail("Addressed", &detail, json, quiet)
}

fn run_resolve(
    service: &FeedbackService,
    args: ResolveArgs,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    let author = match args.r#as.unwrap_or(CliActor::Human) {
        CliActor::Human => build_human_author(args.author_name)?,
        CliActor::Agent => build_agent_author(args.author_name)?,
    };

    let req = ResolveFeedbackRequest {
        disposition: args.disposition.into(),
        author,
        note: args.note,
        expected_etag: parse_optional_etag(args.expected_etag.as_deref())?,
    };

    let detail = service.resolve_feedback(&args.id, req)?;
    output::print_mutation_detail("Resolved", &detail, json, quiet)
}

fn run_bulk_resolve(
    service: &FeedbackService,
    args: BulkResolveArgs,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    let req = BulkResolveRequest {
        author: build_human_author(args.author_name)?,
        status: args.status.map(Into::into),
        disposition: args.disposition.map(Into::into),
        note: args.note,
        thread_ids: None,
    };

    let resp = service.bulk_resolve_feedback(req)?;
    output::print_bulk_resolve(&resp, json, quiet)
}

fn run_reopen(
    service: &FeedbackService,
    args: ReopenArgs,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    let author = match args.r#as.unwrap_or(CliActor::Human) {
        CliActor::Human => build_human_author(args.author_name)?,
        CliActor::Agent => build_agent_author(args.author_name)?,
    };

    let req = ReopenFeedbackRequest {
        author,
        reason: args.reason,
        expected_etag: parse_optional_etag(args.expected_etag.as_deref())?,
    };

    let detail = service.reopen_feedback(&args.id, req)?;
    output::print_mutation_detail("Reopened", &detail, json, quiet)
}

fn run_delete(
    service: &FeedbackService,
    args: DeleteArgs,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    let req = DeleteFeedbackRequest {
        expected_etag: parse_optional_etag(args.expected_etag.as_deref())?,
    };
    service.delete_feedback(&args.id, req)?;
    output::print_delete(&args.id, json, quiet)
}

fn run_refresh(
    service: &FeedbackService,
    args: RefreshArgs,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    let path = args
        .path
        .as_deref()
        .map(normalize_filter_path)
        .transpose()?;
    service.refresh_feedback(args.id.as_deref(), path.as_deref())?;
    output::print_refresh(args.id.as_deref(), path.as_deref(), json, quiet)
}

fn parse_optional_etag(raw: Option<&str>) -> Result<Option<Sha256Hex>, CliError> {
    raw.map(|s| Sha256Hex::parse(s.trim()).map_err(CliError::from))
        .transpose()
}
