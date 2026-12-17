mod agents;
mod cli;
mod client;
mod config;
mod host;
mod identity;
mod mcp;
mod proto;
mod setup;
mod tui;
mod uploads;

use clap::{Parser, Subcommand};
use std::io::IsTerminal;

#[derive(Parser)]
#[command(name = "abu", version, about = "Drive your real Chromium browsers from Auren and other local agents")]
struct Cli {
    #[command(flatten)]
    opts: cli::Opts,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// The native messaging host (the browser starts this; you don't need to).
    Host,
    /// MCP server on stdio, for agents.
    Mcp {
        /// Don't put opened or claimed tabs into tab groups
        #[arg(long)]
        no_group: bool,
    },
    /// Set abu up: a browser (`abu setup brave`), an agent (`abu setup agent claude`), or uploads.
    #[command(args_conflicts_with_subcommands = true)]
    Setup {
        #[command(subcommand)]
        what: Option<cli::SetupWhat>,
        /// Browser to set up (default: every installed one). Opens its extensions page where the extension
        /// still needs loading.
        browser: Option<String>,
        /// Replace a host entry that starts another program
        #[arg(long)]
        force: bool,
        /// Don't open the browser's extensions page
        #[arg(long)]
        no_open: bool,
    },
    /// Check the setup: browsers, profiles, agents, uploads, and what's missing.
    Doctor {
        /// The state as JSON, for agents
        #[arg(long)]
        json: bool,
    },
    #[command(flatten)]
    Client(cli::Cmd),
}

fn main() {
    // Chrome starts the host with the caller origin as its only argument.
    let from_browser = std::env::args().nth(1).is_some_and(|a| a.starts_with("chrome-extension://"));
    let (opts, command) = if from_browser {
        (None, Some(Command::Host))
    } else {
        let c = Cli::parse();
        (Some(c.opts), c.command)
    };
    let result = match (command, opts) {
        (Some(Command::Host), _) => host::run().map_err(|e| e.to_string()),
        (Some(Command::Mcp { no_group }), Some(o)) => mcp::run(&o, no_group),
        (Some(Command::Client(cmd)), Some(o)) => cli::run(cmd, &o).map_err(|e| e.with_data()),
        (Some(Command::Setup { what: Some(w), .. }), _) => cli::setup_what(w),
        (Some(Command::Setup { what: None, browser, force, no_open }), _) => cli::setup(browser.as_deref(), force, !no_open),
        (Some(Command::Doctor { json }), _) => std::process::exit(if cli::doctor(json) { 0 } else { 1 }),
        (None, _) if std::io::stdout().is_terminal() => tui::run().map_err(|e| e.to_string()),
        _ => {
            eprintln!("usage: abu <command> [options]; try `abu ls`, `abu tabs`, `abu mcp`, or `abu --help`");
            std::process::exit(2);
        }
    };
    if let Err(e) = result {
        eprintln!("abu: {e}");
        std::process::exit(1);
    }
}
