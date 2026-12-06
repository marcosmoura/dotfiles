#!/usr/bin/env bash
# Antigravity CLI status line. agy pipes the session state as JSON on stdin and
# shows what this prints. Layout:
#   line 1: MODE  model (effort)  state  tok/s
#   line 2: dir branch  context bar  quota groups  cost  extras
# tps is not in the payload: it is the growth of context_window.total_output_tokens
# between two runs while the agent works, and the last value is kept in between.
set -u

input="$(cat)"
state_dir="${XDG_CACHE_HOME:-$HOME/.cache}/agy-statusline"
mkdir -p "$state_dir" 2>/dev/null

fields="$(jq -r '[
  (if (.session_id // "") == "" then "none" else (.session_id | tostring | gsub("[\t\r\n]"; "")) end),
  ((.context_window.total_output_tokens // 0) | if type == "number" then floor else 0 end),
  (if (.agent_state // "") == "" then "idle" else (.agent_state | tostring | gsub("[\t\r\n]"; "")) end)
] | @tsv' <<<"$input" 2>/dev/null)" || fields=$'none\t0\tidle'
IFS=$'\t' read -r sid out_tokens state <<<"$fields"
[[ "$out_tokens" =~ ^[0-9]+$ ]] || out_tokens=0
sid="${sid//[^A-Za-z0-9_-]/}"
tps=""
if [[ -n "$sid" ]]; then
  file="$state_dir/$sid"
  now="$(date +%s)"
  prev_ts=0 prev_tokens=0 prev_tps=""
  if [[ -f "$file" ]]; then
    read -r prev_ts prev_tokens prev_tps <"$file" || true
  fi
  [[ "$prev_ts" =~ ^[0-9]+$ ]] || prev_ts=0
  [[ "$prev_tokens" =~ ^[0-9]+$ ]] || prev_tokens=0
  tps="$prev_tps"
  if [[ "$state" != "idle" ]] && ((out_tokens > prev_tokens && prev_ts > 0)); then
    dt=$((now - prev_ts))
    if ((dt >= 1 && dt <= 30)); then
      tps=$(((out_tokens - prev_tokens) / dt))
    fi
  fi
  echo "$now $out_tokens $tps" >"$file"
fi

cwd="$(jq -r '.workspace.current_dir // .cwd // ""' <<<"$input" 2>/dev/null)" || cwd=""
branch=""
if [[ -n "$cwd" && -d "$cwd" ]]; then
  branch="$(git -C "$cwd" symbolic-ref --short -q HEAD 2>/dev/null)" || branch=""
fi

jq -r --arg tps "$tps" --arg branch "$branch" '
  def c($n; $s): "\u001b[38;5;\($n)m\($s)\u001b[0m";
  def b($n; $s): "\u001b[1;38;5;\($n)m\($s)\u001b[0m";
  def dim($s): "\u001b[38;5;242m\($s)\u001b[0m";
  def dur($s):
    if $s == null then ""
    elif $s >= 86400 then "\($s / 86400 | floor)d\(($s % 86400) / 3600 | floor)h"
    elif $s >= 3600 then "\($s / 3600 | floor)h\(($s % 3600) / 60 | floor)m"
    else "\([($s / 60 | floor), 0] | max)m" end;
  def tone($used): if $used >= 85 then 203 elif $used >= 60 then 215 else 114 end;
  def tok($n):
    if $n >= 1000000 then "\($n / 100000 | floor / 10)M"
    elif $n >= 1000 then "\($n / 1000 | floor)k"
    else "\($n)" end;
  def bar($pct; $w):
    ([([($pct * $w / 100) | round, $w] | min), 0] | max) as $f
    | c(tone($pct); ([range($f) | "▰"] | join("")))
      + dim(([range($w - $f) | "▱"] | join("")));
  def sep: dim("  │  ");

  ( (.cycle_mode // "default") as $m
    | (if $m == "auto" then b(114; "AUTO")
       elif $m == "plan" then b(111; "PLAN")
       elif $m == "accept-edits" then b(215; "EDITS")
       else b(245; "DEFAULT") end) ) as $mode
  | (if .agent.name then c(183; .agent.name) else "" end) as $agent
  | (b(81; (.model.display_name // "no model"))
     + ((.model.effort // "") as $e
        | if $e != "" and ((.model.display_name // "") | ascii_downcase | contains($e) | not)
          then dim(" \($e)") else "" end)) as $model
  | (.agent_state // "idle") as $st
  | (if $st == "idle" then dim("idle")
     elif $st == "error" then c(203; $st)
     else c(215; "● \($st)") end
     + (if .tool_confirmation_pending then c(203; " approval?") else "" end)) as $state
  | (if $tps != "" then c(150; "\($tps) tok/s") else "" end) as $speed

  | ((.workspace.current_dir // .cwd // "") | split("/") | last // "") as $dir
  | ((if $dir != "" then b(111; $dir) else "" end)
     + (if $branch != "" then c(183; "  \($branch)") else "" end)) as $where
  | (if .context_window.used_percentage != null then
       (.context_window.used_percentage | round) as $u
       | (.context_window.context_window_size // 0) as $size
       | dim("ctx ") + bar($u; 8) + c(tone($u); " \($u)%")
         + dim(" \(tok($size * $u / 100 | floor))/\(tok($size))")
     else "" end) as $ctx
  | ((.quota // {}) | to_entries | map(select(.value.disabled != true))
     | map(
         .key as $k | .value as $v
         | (if ($k | startswith("3p-")) then "3P" else "G" end) as $grp
         | ($k | sub("^3p-"; "") | sub("^gemini-"; "") | sub("weekly"; "wk") | sub("monthly"; "mo")) as $label
         | (100 - (($v.remaining_fraction // 1) * 100 | round)) as $used
         | {grp: $grp, text: (dim($label + " ") + c(tone($used); "\($used)%")
             + (if $used >= 85 and $v.reset_in_seconds != null then dim(" ↻\(dur($v.reset_in_seconds))") else "" end))})
     | group_by(.grp) | reverse
     | map(dim(.[0].grp + " ") + (map(.text) | join(" ")))
     | join("  ")) as $quota
  | (if .cost.total_usd != null and .cost.total_usd > 0
     then c(223; "$\(.cost.total_usd * 100 | round / 100)") else "" end) as $cost
  | ([ (if (.subagents // []) | map(select(.status == "running")) | length > 0
        then c(183; "\((.subagents | map(select(.status == "running")) | length)) subagents") else empty end),
       (if (.task_count // 0) > 0 then c(215; "\(.task_count) queued") else empty end)
     ] | join(" ")) as $extras

  | ([$mode, $agent, $model, $state, $speed] | map(select(. != "")) | join(sep)),
    ([$where, $ctx, $quota, $cost, $extras] | map(select(. != "")) | join(sep))
' <<<"$input" 2>/dev/null || echo "statusline: bad payload"
