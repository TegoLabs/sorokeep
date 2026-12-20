import type Database from "better-sqlite3";
import { getAllContracts } from "../db/repositories.js";

export const TOP_LEVEL_COMMANDS = [
  "watch",
  "status",
  "check",
  "daemon",
  "alerts",
  "guard",
  "costs",
  "restore",
  "channels",
  "completion",
];

export const ALERTS_SUBCOMMANDS = ["add", "list", "remove", "test", "history"];
export const CHANNELS_SUBCOMMANDS = ["add", "list", "fund"];
export const STATUS_CONTRACT_COMMANDS = ["status", "check", "costs", "guard", "restore"];

export function getCompletionSuggestions(
  db: Database.Database,
  words: string[],
  cursorIndex: number,
): string[] {
  if (words.length <= 1 || cursorIndex <= 1) {
    return TOP_LEVEL_COMMANDS;
  }
const normalizedWords = words.slice(1, cursorIndex + 1);
  const firstCommand = normalizedWords[0];

  if (firstCommand === "alerts") {
    if (cursorIndex === 2) {
      return ALERTS_SUBCOMMANDS;
    }
    return [];
  }

 if (firstCommand && STATUS_CONTRACT_COMMANDS.includes(firstCommand) && cursorIndex === 2) {
    const contracts = getAllContracts(db)
      .map((contract) => contract.id)
      .filter((id): id is string => typeof id === "string");
    return contracts;
  }

  return TOP_LEVEL_COMMANDS.filter((cmd) => cmd.startsWith(normalizedWords[0] ?? ""));
}

export function renderBashCompletionScript(): string {
  return `#!/usr/bin/env bash
_sorokeep_complete() {
  local cur prev words cword
  _init_completion -n : || return

  local suggestions
  suggestions=$(sorokeep completion --query --cursor "$cword" "\${words[@]}" 2>/dev/null)
  COMPREPLY=( $(compgen -W "$suggestions" -- "$cur") )
}
complete -F _sorokeep_complete sorokeep
`;
}

export function renderZshCompletionScript(): string {
  return [
    "#compdef sorokeep",
    "",
    "_sorokeep() {",
    "  local -a suggestions",
    "  local -a words",
    "",
    '  local current_word=${words[CURRENT]}',
    '  suggestions=( ${(f)"$(sorokeep completion --query --cursor "$CURRENT" "${words[@]}")"} )',
    "  _describe 'values' suggestions",
    "}",
    "",
    "compdef _sorokeep sorokeep",
    "",
  ].join("\n");
}

export function renderFishCompletionScript(): string {
  return [
    "function __sorokeep_complete",
    "  set -l cmd (commandline -poc)",
    "  if test (count $cmd) -le 1",
    "    printf '%s\\n' watch status check daemon alerts guard costs restore channels completion",
    "    return",
    "  end",
    "  set -l current (commandline -t)",
    "  sorokeep completion --query --cursor (count $cmd) $cmd[2..-1] 2>/dev/null",
    "end",
    "",
    "complete -c sorokeep -a '(__sorokeep_complete)'",
    "",
  ].join("\n");
}

export function generatePowerShellCompletion(): string {
  return [
    "$script:sorokeep_completion = {",
    "  param($wordToComplete, $commandAst, $cursorPosition)",
    "",
    "  $words = @($commandAst.CommandElements | ForEach-Object { $_.Value })",
    "  $suggestions = & sorokeep completion --query --cursor ($words.Count) $words 2>`$null",
    "",
    "  $suggestions | ForEach-Object {",
    "    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)",
    "  }",
    "}",
    "",
    "Register-ArgumentCompleter -Native -CommandName sorokeep -ScriptBlock $script:sorokeep_completion",
    "",
  ].join("\n");
}