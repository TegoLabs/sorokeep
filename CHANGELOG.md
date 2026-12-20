# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Terraform and Pulumi servers can be opened with `aws ssm start-session`. There was no way in to add a contract
- `daemon --metrics-host`, so that metrics can be scraped from outside a container
- Alerts when a watched entry expires (even if a low-TTL alert is already open), is not found on the network, or could not be checked for over an hour. Alert events carry a `reason`: `low_ttl`, `expired`, `missing` or `unchecked`
- `status` shows entries that are not found, and the daemon summary shows extended, expired and not-found entries
- MCP server permission modes: `mcp.mode` config option, defaulting to `read-only`, which refuses tools not tagged read-only
- Pluggable alert channel registry with built-in channel registration
- Contributor guide for adding new alert channels
- Architecture documentation explaining daemon cycle data flow
- Pull request and issue templates
- CODEOWNERS file with mandatory review on key-handling paths
- Auto-release workflow on version bump

### Security
- The MCP rate limit, access token and metrics apply to every tool; `get_contract_status` and `get_extension_costs` bypassed them
- `guard --tag --keypair S...` no longer writes the raw secret key to the database. Only `env:` and `vault:` references can be stored
- Raw keys stored by earlier versions are erased when the database is opened or a backup is restored, with a notice naming the affected accounts. **Rotate those keys**, then re-run `guard --auto-extend` with `--keypair-env` or `--keypair-vault`: the daemon cannot extend those contracts until you do
- Terraform and Pulumi templates build a pinned commit of the official repository (previously a third-party fork), and leave SSH closed by default

### Changed
- Terraform and Pulumi install a commit with protocol 30 support by default. v1.1.0, the earlier default, cannot read the current networks
- **Terraform and Pulumi: run `sorokeep db export` on your server and keep the file before applying this version.** It replaces the server, and the database was on it. From now on the database has its own disk and survives, and a new `sorokeep_ref` really is deployed; earlier it had no effect on a running server
- Slack alerts require an incoming webhook URL. The documented `slackToken` and `SOROKEEP_SLACK_TOKEN` were never used, and channel names such as `#alerts` were accepted but could not be delivered to
- `docker compose up` runs the daemon for testnet and reads keys and tokens from `.env`; the private network moved to `docker-compose.devnet.yaml`. Prometheus and Grafana listen on 127.0.0.1 only
- `history`, `resources` and resource alerts (`--cpu-limit`, `--mem-limit`) are hidden: nothing records the data they need yet. Adding a resource alert says that it will not fire
- Upgrade stellar-sdk to 16.4.1: earlier versions cannot decode protocol 30, which testnet and mainnet now run
- Budgets run per calendar month (UTC) everywhere; `budget status` and the budget metric previously used the last 30 days
- `guard --max-fee none` removes a fee ceiling; leaving `--max-fee` out now keeps the current one
- `guard --tag` now requires `--auto-extend` or `--disable`; previously it enabled auto-extension without being asked
- Widen channel_type CHECK constraints for pluggable alert channels
- Source dispatcher's default channel map from the registry
- Move `dispatcher.test.ts` into the active tests/ tree
- Consolidate publish into release workflow

### Fixed
- `guard --tag ... --dry-run` is refused. It switched auto-extension on for every contract with the tag
- `sorokeep --version` and the MCP server report the real version. They said 0.1.2
- The command reference lists every command, and is generated from the program with `npm run docs:cli`
- Logs go to stderr when there is no terminal, as under Docker or systemd. They went to a file called `stdout` in the current folder, and the daemon stopped if it could not create that file
- `LOG_LEVEL` works, as the documentation says
- Error details are no longer mixed into `--json` output
- `pulumi up` in `devops/pulumi` creates the server. It created nothing
- Terraform and Pulumi on Ubuntu 24.04: setup stopped at a package that no longer exists, before installing sorokeep
- With several RPC endpoints configured, an unclear answer to a submitted transaction could lead to a second one, paid for twice. The original is now looked up first
- Fees are no longer counted against a budget when the RPC refused the transaction or it expired unused, and are counted when a manual extension or restore never reports its result
- A restore that was paid for is no longer reported as failed because reading the new TTL failed
- An entry that was restored only briefly alerts again when it expires again
- Telegram alerts for expired entries: Telegram rejected every one of them
- PagerDuty and Opsgenie incidents are closed when a contract is upgraded, and when a monitoring outage ends while the TTL is low
- A budget alert that could not be delivered is sent again on the next cycle
- Restoring a backup from an earlier version keeps budget pools and digest settings that the backup does not contain
- `rpcUrl` in the config file applies to every command and to the daemon, for the configured network. Only `watch --config` used it
- The Docker image builds again: it has not since October 2026
- An RPC endpoint, alert channel or Vault server that accepts a connection but never answers is given up on after 20 to 30 seconds. One such request stopped the daemon for good, with no error
- `guard --predictive` extends early as documented, and `status` predicts when an entry reaches its threshold. Neither ever did anything
- `budget status` shows small amounts instead of rounding them to 0.00
- `sorokeep check` looks at the network instead of the last saved reading. It passed when a contract had never been checked, had no entries, or `--fail-under` was not a number
- The GitHub Action works: it called `check` with options that did not exist, and its script could not run on GitHub's Linux machines. CI now runs it
- Backups restore fee ceilings, predictive cycles, extra alert targets, per-entry-type policies, budget pools, digests, group poll intervals and policy history; they were dropped without warning
- A backup from an older version can be restored after upgrading
- A contract upgrade is followed: the daemon watches and extends the code the contract runs now. It kept paying for the old code and never watched the new code
- An alert that cannot be delivered is retried hourly while its problem lasts; it was dropped after five attempts (about 25 minutes)
- Running `watch` again no longer erases the contract's name and tags or lifts a pause
- A fee is tracked when the connection drops while sending a transaction, and no fee is counted when the network is too busy to accept one
- `watch --storage-keys` works from the command line; it always crashed
- `watch --no-introspection` takes effect, and `watch` on an already watched contract applies the new options instead of reporting a cached result
- A recovery sends one notice per alert target; with several targets each one received several
- An alert delivered after the problem ended is followed by its recovery notice, so it no longer stays open in PagerDuty or Opsgenie
- A used-up budget alerts every target once per month and limit, instead of one target every cycle
- `watch` keeps watching storage keys and WASM code the network does not return, and warns about them; they were dropped silently
- Contracts with more than 200 watched entries can be checked
- `budget set` limits are now enforced. They were saved but never checked, so **limits you set earlier take effect after upgrading**
- Extension costs are recorded from the fee the network charged; they were always empty, so spending showed as 0
- Fees of failed, timed-out, manual and restore transactions count against the budget
- The fee is re-checked against the ceiling and remaining budget just before signing
- `pause` also stops auto-extension, not only monitoring
- A failed simulation is reported as a failure instead of success with a zero fee, and `guard --dry-run` exits 1
- Fee estimates are no longer reused across different target TTLs
- The hourly rate limit counts transactions instead of entries
- Sponsored (fee-bump) transactions no longer bid several times the required fee
- `clone-config` and `guard export`/`import` keep the fee ceiling
- CRLF-unsafe comment-stripping regex
- Channel_type live migration for existing databases
- Release workflow to use tag-based version detection

## [1.0.0] - 2026-07-10

### Added
- Alert channel registry with five built-in channels (webhook, Slack, Discord, Telegram, PagerDuty)
- Tests for registry-driven CLI channel resolution
- Architecture documentation (ARCHITECTURE.md)
- CODEOWNERS with mandatory review on key-handling paths
- Pull request, bug report, and feature request templates
- Code of conduct and security policy
- Auto-release workflow on version bump

### Changed
- Upgrade @stellar/stellar-sdk from v15 to v16
- Widen channel_type CHECK constraints for pluggable alert channels
- Move pino-pretty to devDependencies
- Remove unnecessary optional dependency

### Fixed
- Error type narrowing in status command catch block
- envelopeXdr type for stellar-sdk v16 GetTransactionResponse
- Unused CostSummary import and sequence type for stellar-sdk v16
- TypeScript type narrowing for StateChangeAlertEvent in template context
- Unnecessary escape lint errors in zsh completion script generation
- Useless assignment lint errors in alert template context builder
- CRLF-unsafe comment-stripping regex in schema migrations
- StopDaemon re-entrance bug
- SQL injection in LIMIT clauses
- Webhook timeout standardization to 10s

### Security
- Fix SQL injection in LIMIT clauses
- Add npm audit step to CI pipeline

## [0.1.2] - 2025-06-15

### Added
- MCP (Model Context Protocol) server with stdio transport
- MCP tools: list_watched_contracts, get_contract_status, get_extension_costs
- Production Docker container with multi-stage build
- Devnet sandbox Docker compose template
- GitLab CI template with sorokeep check command
- Systemd service descriptor for daemon
- ChannelAccountPool for concurrent TTL extensions
- Channels add/list/fund subcommands
- Check command with threshold exit-code and JSON output
- GitHub Actions composite action for TTL checks
- Budget tracking system with SQLite persistence
- Budget configuration and enforcement commands
- AWS Secrets Manager integration for key retrieval
- HashiCorp Vault integration for key retrieval
- Fee bump and sponsorship support
- Adaptive polling intervals with per-contract overrides
- State value diff detection
- History command showing state changes
- Database export and import commands
- Database maintenance commands (vacuum, analyze)
- Schema migration engine
- Resources command
- Inspect command for decoded entry values
- Dry-run flag to guard command
- SCVal-to-JSON type translator
- Config fallback, unwatch, pause/resume monitoring
- Per-contract polling interval overrides
- JSON structured log mode
- Shell completion for bash/zsh
- Rolling average cost anomaly detection
- Rent cost projection model (30/60/90-day windows)
- Resolution notifications when alerts recover
- Alert on resource consumption spikes
- Alert on configured state changes
- Watch command batch file support
- Library API exports (watchContract, runMonitorCycle)
- Bad_sequence error recovery with sequence refresh and retry

### Changed
- Rename project from soroban-sentinel to sorokeep
- Integrate auto-extension into monitor cycle
- Rework ExtendFootprintTTLOp with simulation and fee parsing
- Standardize webhook alert timeout to 10s
- Change no-explicit-any ESLint rule from off to warn
- Use npm ci for deterministic CI builds

### Fixed
- Restore schema.sql and add poll_interval_seconds
- TS compilation errors and ESLint interface errors
- RPC simulation error handling in simulateExtension
- Missing assertSimulationSuccess function
- Duplicate column in schema
- Duplicate submitRestore function
- Budget tracking tests and schema
- Schema corruption and linting bypasses
- Various merge conflict resolutions
- CI build and test errors for cost anomaly detection
- Address CodeRabbit review feedback across multiple modules

### Security
- Mask private keys in all console and log outputs

## [0.1.1] - 2025-05-01

### Fixed
- Add explicit file extensions to imports for ESM compatibility

## [0.1.0] - 2025-04-15

### Added
- Initial project scaffold with TypeScript, Vitest, and ESLint
- SQLite database schema and initialization functions
- Repository access functions for contracts, entries, policies, alerts, and extensions
- StellarRpcClient with health check and contract instance retrieval
- Ledger time formatting and TTL classification utilities
- Logger module with configurable pino-based logging
- Watch command for monitoring Soroban contract TTL
- Daemon loop with re-entrance guard and onCycle hook
- Status command displaying TTL health from DB
- Monitor cycle implementation (Layer 1 of daemon)
- Alert system: webhook, Slack, Discord, Telegram, PagerDuty delivery channels
- Alert dispatcher with delivery tracking (delivered/delivered_at)
- Alerts CLI commands (add, list, remove)
- Alert event types and delivery payload definitions
- Mark alert delivered repository updater
- CI: GitHub Actions for npm publishing to npm and GitHub Packages
- CI: Push/PR workflow for test feedback
- CONTRIBUTING.md with detailed setup and contribution guidelines
- README.md with project overview and usage instructions
- MIT License

### Changed
- Rename binary from sorokeep to sentinel (later reverted)
- Refactor database schema handling to read from schema.sql file
- Various dependency and configuration updates

### Fixed
- TTL classification logic to use strict inequality
- Sentinal database path and configuration
- Package.json files entry and missing CONTRIBUTING.md in files list
- Various formatting and punctuation fixes in docs

[Unreleased]: https://github.com/AbdulmalikAlayande/sorokeep/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/AbdulmalikAlayande/sorokeep/releases/tag/v1.0.0

<!--
0.1.0/0.1.1/0.1.2 were real package.json version bumps in this project's
history (see e.g. "chore: bump version to 0.1.2") but were never tagged
as GitHub releases, so no comparison links are included for them here to
avoid pointing at tags that don't exist.
-->
