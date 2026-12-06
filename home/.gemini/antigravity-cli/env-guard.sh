#!/usr/bin/env bash
# Antigravity PreToolUse hook: keeps the agent out of .env files, the way the
# OpenCode and Claude Code permission rules do (read deny on *.env and *.env.*,
# ask for shell commands that mention them). Antigravity's own read_file rules
# only match whole paths, so they cannot express this.
#
# Registered in ~/.gemini/config/hooks.json by `mise run agents`. Reads the hook
# payload on stdin and prints the decision as JSON.
set -euo pipefail

# A guard that cannot run must not wave everything through.
fail() {
  printf '{"decision":"deny","reason":"env-guard hook failed: %s"}\n' "$1"
  exit 0
}

command -v jq >/dev/null 2>&1 || fail "jq is not installed"

jq -c '
  def env_file: test("(^|/)[^/]*\\.env(\\.[^/]*)?$"; "i");
  (.toolCall // {}) as $call
  | ($call.args // {}) as $args
  | if $call.name == "run_command" and (($args.CommandLine // "") | test("\\.env"; "i")) then
      { decision: "ask", reason: "This command mentions a .env file." }
    elif ($call.name == "read_file" or $call.name == "view_file")
      and (($args.Path // $args.AbsolutePath // "") | env_file) then
      { decision: "deny", reason: "Reading .env files is not allowed." }
    else
      { decision: "allow" }
    end
' 2>/dev/null || fail "could not read the hook payload"
