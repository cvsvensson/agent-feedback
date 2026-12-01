//! Unified CLI entrypoint for `agent-feedback` (`DESIGN.md §7.2`).

mod cli;
mod error;
mod output;
mod skill;
mod workspace;

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::process::ExitCode;
use std::sync::Arc;

use clap::Parser;
use feedback_app::{
    classify_workspace_media_type, url_encode, AppError, FeedbackService, ServiceConfig,
};
use feedback_domain::{
    AnchorSelector, ArtifactAnchor, ArtifactTarget, CreateFeedbackRequest, DeleteFeedbackRequest,
    DomainError, FeedbackStatus, IncomingDecisionRequest, ListFeedbackQuery, ReopenFeedbackRequest,
    ReplyFeedbackRequest, ResolveFeedbackRequest, Sha256Hex, TextQuote, ThreadOrigin, ThreadRef,
};
use feedback_server::{run_stdio_rpc, FeedbackServer, ServerConfig, StdioRpcConfig};
use tracing::warn;
use tracing_subscriber::EnvFilter;

use crate::cli::{
    Cli, Command, CreateArgs, DecideArgs, DeleteArgs, GetArgs, ListArgs, OpenArgs, RefreshArgs,
    ReopenArgs, ReplyArgs, ResolveArgs, ServeArgs,
};
use crate::error::{print_error, print_usage_error, CliError};
use crate::output::ServerStartInfo;
use crate::workspace::{
    discover_workspace_root, find_ancestor_workspace, normalize_filter_path, normalize_target_path,
    parse_line_span,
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

    let json = cli.json;
    let quiet = cli.quiet;
    if let Err(err) = init_tracing(&cli) {
        print_error(&err, json);
        return ExitCode::from(err.exit_code());
    }
    match run(cli, json, quiet) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            let code = err.exit_code();
            print_error(&err, json);
            ExitCode::from(code)
        }
    }
}

fn init_tracing(cli: &Cli) -> Result<(), CliError> {
    let default_level = if cli.quiet { "error" } else { "warn" };
    let filter =
        EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(default_level));

    match &cli.command {
        Command::Mcp(args) => {
            if let Some(log_path) = &args.log_file {
                if let Some(parent) = log_path.parent().filter(|p| !p.as_os_str().is_empty()) {
                    std::fs::create_dir_all(parent).map_err(|err| {
                        CliError::io(format!(
                            "failed to create MCP log directory `{}`: {err}",
                            parent.display()
                        ))
                    })?;
                }
                let file = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(log_path)
                    .map_err(|err| {
                        CliError::io(format!(
                            "failed to open MCP log file `{}`: {err}",
                            log_path.display()
                        ))
                    })?;
                let _ = tracing_subscriber::fmt()
                    .with_env_filter(filter)
                    .with_writer(std::sync::Mutex::new(file))
                    .with_ansi(false)
                    .without_time()
                    .try_init();
            } else {
                let _ = tracing_subscriber::fmt()
                    .with_env_filter(filter)
                    .with_writer(std::io::stderr)
                    .with_ansi(false)
                    .without_time()
                    .try_init();
            }
        }
        _ => {
            let _ = tracing_subscriber::fmt()
                .with_env_filter(filter)
                .with_writer(std::io::stderr)
                .without_time()
                .try_init();
        }
    }

    Ok(())
}

fn run(cli: Cli, json: bool, quiet: bool) -> Result<(), CliError> {
    match cli.command {
        Command::Mcp(args) => skill::run_mcp(cli.workspace.as_deref(), &args),
        Command::InitSkill(args) => {
            skill::run_init_skill(cli.workspace.as_deref(), &args, json, quiet)
        }
        Command::Open(args) => run_open(cli.workspace.as_deref(), args, json, quiet),
        Command::Serve(args) => {
            let service = open_service(cli.workspace.as_deref())?;
            if args.stdio_rpc {
                run_stdio_rpc_cli(service)
            } else {
                run_serve(service, args, json, quiet)
            }
        }
        Command::List(args) => {
            let service = open_service(cli.workspace.as_deref())?;
            run_list(&service, args, json)
        }
        Command::Get(args) => {
            let service = open_service(cli.workspace.as_deref())?;
            run_get(&service, args, json)
        }
        Command::Create(args) => {
            let service = open_service(cli.workspace.as_deref())?;
            run_create(&service, args, json, quiet)
        }
        Command::Reply(args) => {
            let service = open_service(cli.workspace.as_deref())?;
            run_reply(&service, args, json, quiet)
        }
        Command::Resolve(args) => {
            let service = open_service(cli.workspace.as_deref())?;
            run_resolve(&service, args, json, quiet)
        }
        Command::Reopen(args) => {
            let service = open_service(cli.workspace.as_deref())?;
            run_reopen(&service, args, json, quiet)
        }
        Command::Delete(args) => {
            let service = open_service(cli.workspace.as_deref())?;
            run_delete(&service, args, json, quiet)
        }
        Command::Adopt(args) => {
            let service = open_service(cli.workspace.as_deref())?;
            let details = service.adopt_feedback(&decision_request(&service, args)?)?;
            output::print_adopted(&details, json, quiet)
        }
        Command::Dismiss(args) => {
            let service = open_service(cli.workspace.as_deref())?;
            let dismissed = service.dismiss_feedback(&decision_request(&service, args)?)?;
            output::print_dismissed(dismissed, json, quiet)
        }
        Command::Refresh(args) => {
            let service = open_service(cli.workspace.as_deref())?;
            run_refresh(&service, args, json, quiet)
        }
        Command::Gc => {
            let service = open_service(cli.workspace.as_deref())?;
            let removed = service.gc_blobs()?;
            output::print_gc(removed, json, quiet)
        }
        Command::Init(args) => {
            let service = open_service(cli.workspace.as_deref())?;
            let report = service.init_workspace(args.private)?;
            output::print_init(&report, json, quiet)
        }
        Command::Doctor => {
            let service = open_service(cli.workspace.as_deref())?;
            let report = service.doctor()?;
            output::print_doctor(&report, json)
        }
    }
}

fn open_service(explicit_workspace: Option<&std::path::Path>) -> Result<FeedbackService, CliError> {
    let root = discover_workspace_root(explicit_workspace)?;
    Ok(FeedbackService::open(ServiceConfig::new(root))?)
}

fn run_stdio_rpc_cli(service: FeedbackService) -> Result<(), CliError> {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|err| CliError::io(format!("failed to start async runtime: {err}")))?;

    rt.block_on(async move {
        run_stdio_rpc(Arc::new(service), StdioRpcConfig::default()).await?;
        Ok(())
    })
}

fn run_open(
    explicit_workspace: Option<&std::path::Path>,
    args: OpenArgs,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    let (service, effective_target) = if explicit_workspace.is_none() {
        let cwd = std::env::current_dir().map_err(|err| {
            CliError::io(format!(
                "failed to determine current working directory: {err}"
            ))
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
                (open_service(Some(dir))?, None)
            } else {
                (open_service(None)?, args.target)
            }
        } else {
            (open_service(None)?, args.target)
        }
    } else {
        (open_service(explicit_workspace)?, args.target)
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
        CliError::usage(format!(
            "invalid --http socket address `{}`: {err}",
            args.http
        ))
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
        search: args.search,
        limit: args.limit,
        offset: args.offset,
        include_incoming: args.incoming,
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
        author: args.r#as.into(),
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
    let req = ReplyFeedbackRequest {
        body: args.message,
        author: args.r#as.into(),
        expected_etag: parse_optional_etag(args.expected_etag.as_deref())?,
    };

    let detail = service.reply_feedback(&args.id, req)?;
    output::print_mutation_detail("Updated", &detail, json, quiet)
}

fn run_resolve(
    service: &FeedbackService,
    args: ResolveArgs,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    let req = ResolveFeedbackRequest {
        reply: args.reply,
        author: args.r#as.into(),
        expected_etag: parse_optional_etag(args.expected_etag.as_deref())?,
    };

    let detail = service.resolve_feedback(&args.id, req)?;
    output::print_mutation_detail("Resolved", &detail, json, quiet)
}

fn run_reopen(
    service: &FeedbackService,
    args: ReopenArgs,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    let req = ReopenFeedbackRequest {
        reply: args.reply,
        author: args.r#as.into(),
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

/// The threads named by id, or every Incoming thread from `--from`, pinned to their listed content.
fn decision_request(
    service: &FeedbackService,
    args: DecideArgs,
) -> Result<IncomingDecisionRequest, CliError> {
    let Some(source) = args.from else {
        let threads = args
            .ids
            .into_iter()
            .map(|id| ThreadRef {
                id,
                expected_etag: None,
            })
            .collect();
        return Ok(IncomingDecisionRequest { threads });
    };
    let pdf_path = (source != "repository")
        .then(|| normalize_filter_path(&source))
        .transpose()?;
    let listed = service.list_feedback(&ListFeedbackQuery {
        path: pdf_path.clone(),
        include_incoming: true,
        limit: Some(u32::MAX),
        ..ListFeedbackQuery::default()
    })?;
    let threads = listed
        .items
        .into_iter()
        .filter(|item| {
            item.incoming
                && match &pdf_path {
                    None => item.origin == ThreadOrigin::Repository,
                    Some(path) => {
                        matches!(item.origin, ThreadOrigin::PdfAnnotation { .. })
                            && item
                                .target_path
                                .as_ref()
                                .is_some_and(|p| p.as_str() == path)
                    }
                }
        })
        .map(|item| ThreadRef {
            id: item.id.to_string(),
            expected_etag: Some(item.etag),
        })
        .collect();
    Ok(IncomingDecisionRequest { threads })
}

fn parse_optional_etag(raw: Option<&str>) -> Result<Option<Sha256Hex>, CliError> {
    raw.map(|s| Sha256Hex::parse(s.trim()).map_err(CliError::from))
        .transpose()
}
